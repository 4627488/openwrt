// Modified for OpenWrt: isolate MLO profiles and create disabled interfaces.
'use strict';
'require view';
'require form';
'require uci';
'require ui';
'require poll';
'require rpc';

const callLuciWirelessDevices = rpc.declare({
	object: 'luci-rpc',
	method: 'getWirelessDevices',
	expect: { '': {} }
});

const callIwinfoAssoclist = rpc.declare({
	object: 'iwinfo',
	method: 'assoclist',
	params: [ 'device', 'mac' ],
	expect: { results: [] }
});

// ui.Select renders checkboxes but its value accessors only handle radio buttons.
const BandSelect = ui.Select.extend({
	bind(node) {
		this.super('bind', [ node ]);
		this.setChangeEvents(node, 'change');
		const first = node.querySelector('input');
		if (first)
			this.setUpdateEvents(first, 'blur');
		node.addEventListener('change', () => this.triggerValidation());
		return node;
	},

	getValue() {
		return Array.from(this.node.querySelectorAll('input:checked'), input => input.value);
	},

	setValue(value) {
		const selected = uniqueValues(value);
		for (const input of this.node.querySelectorAll('input'))
			input.checked = selected.includes(input.value);
	}
});

function listValues(value) {
	return L.toArray(value).map(v => String(v).trim()).filter(v => v.length > 0);
}

function uniqueValues(value) {
	let seen = {};
	let out = [];

	for (let item of listValues(value)) {
		if (seen[item])
			continue;

		seen[item] = true;
		out.push(item);
	}

	return out;
}

function optionValue(section, option) {
	return uci.get('wireless', section, option);
}

function nextSectionName(prefix) {
	let idx = 0;
	let sid = null;

	do {
		sid = '%s%d'.format(prefix, idx++);
	} while (uci.get('wireless', sid) != null);

	return sid;
}

function radioLabel(radio) {
	const band = { '2g': '2.4 GHz', '5g': '5 GHz', '6g': '6 GHz', '60g': '60 GHz' }[radio.band];
	const details = [ band || radio['.name'] ];
	if (radio.channel && radio.channel != 'auto')
		details.push(_('channel %s').format(radio.channel));
	if (radio.htmode)
		details.push(radio.htmode.replace(/^EHT(\d+)$/, '$1 MHz'));
	return details.join(' · ').replace(/ (GHz|MHz)/g, '\u00a0$1');
}

function isProfile(cfg) {
	return [ 'ap', 'sta' ].includes(cfg.mode) &&
		(cfg.mlo == '1' || uniqueValues(cfg.device).length > 1);
}

// Count clients once per network, even when several radios report the same MLD.
async function readRuntime(status) {
	const states = {};
	for (const cfg of uci.sections('wireless', 'wifi-iface').filter(isProfile)) {
		const devices = new Set();
		const links = new Set();
		for (const [name, radio] of Object.entries(status || {})) {
			for (const iface of radio.interfaces || []) {
				if (iface.section != cfg['.name'] || !radio.up || !iface.ifname)
					continue;
				devices.add(iface.ifname);
				links.add(name);
			}
		}
		states[cfg['.name']] = { devices, links, count: null };
	}

	await Promise.all(Object.values(states).map(async state => {
		if (!state.devices.size)
			return;
		const lists = await Promise.all(Array.from(state.devices, name =>
			L.resolveDefault(callIwinfoAssoclist(name, null), null)));
		if (lists.every(Array.isArray)) {
			const clients = lists.flat().map(sta => sta.mld_addr || sta.mac || sta.addr);
			if (clients.every(Boolean))
				state.count = new Set(clients.map(mac => mac.toLowerCase())).size;
		}
	}));
	return states;
}

function renderStatus(sid, states) {
	const cfg = uci.get('wireless', sid);
	const state = states[sid];
	const node = E('div', { 'data-mlo-status': sid });
	if (cfg.disabled == '1')
		node.appendChild(E('em', _('Disabled')));
	else if (!state?.devices.size)
		node.appendChild(E('em', _('No active interface reported')));
	else {
		node.appendChild(E('strong', _('Active')));
		if (cfg.mode == 'ap' && state.count != null)
			node.appendChild(document.createTextNode(' · ' + _('Clients: %d').format(state.count)));
		node.title = Array.from(state.devices).join(', ');
		const missing = uniqueValues(cfg.device).filter(name => !state.links.has(name));
		if (missing.length)
			node.appendChild(E('div', {}, [ _('Not reported: %s').format(missing.join(', ')) ]));
	}
	return node;
}

return view.extend({
	callLuciWirelessDevices: callLuciWirelessDevices,

	load: function() {
		return Promise.all([
			uci.load('wireless'),
			uci.load('network'),
			L.resolveDefault(this.callLuciWirelessDevices(), {})
		]);
	},

	render: function(data) {
		let m, s, o;
		const radios = uci.sections('wireless', 'wifi-device');
		const networks = uci.sections('network', 'interface');
		const radiosByName = Object.fromEntries(radios.map(r => [ r['.name'], r ]));
		let runtime = {};
		let quickAdd;

		m = new form.Map('wireless', _('Wi-Fi MLO'),
			_('Configured bands are shared by one network. Each client negotiates its own links.'));
		s = m.section(form.GridSection, 'wifi-iface', _('MLO networks'));
		s.anonymous = true;
		s.addremove = true;
		s.sortable = false;
		s.nodescriptions = true;
		s.addbtntitle = _('Add access point');
		s.modaltitle = _('Edit MLO network');
		s.filter = function(sid) {
			return isProfile(uci.get('wireless', sid));
		};
		s.renderSectionPlaceholder = function() {
			return E('em', _('No MLO networks configured. Add an access point to get started.'));
		};
		const renderAdd = s.renderSectionAdd;
		s.renderSectionAdd = function(...args) {
			const buttons = renderAdd.apply(this, args);
			buttons.appendChild(E('button', {
				'type': 'button',
				'class': 'cbi-button cbi-button-add',
				'disabled': this.map.readonly || null,
				'click': ui.createHandlerFn(this, () => quickAdd('sta'))
			}, _('Add client')));
			return buttons;
		};

		quickAdd = function(mode) {
			let selectedRadios = radios.filter(r => /^EHT/.test(r.htmode))
				.sort((a, b) => Number(a.band == '2g') - Number(b.band == '2g'))
				.slice(0, 2).map(r => r['.name']);
			let sid;
			let defaultNetworks = [];

			if (selectedRadios.length < 2) {
				ui.addNotification(null, E('p', _('Configure at least two Wi-Fi 7 radios before creating an MLO interface.')));
				return Promise.resolve();
			}

			if (mode == 'ap') {
				if (networks.some(n => n['.name'] == 'lan'))
					defaultNetworks = [ 'lan' ];
			}
			else {
				if (networks.some(n => n['.name'] == 'wwan'))
					defaultNetworks = [ 'wwan' ];
				else if (networks.some(n => n['.name'] == 'wan'))
					defaultNetworks = [ 'wan' ];
			}

			sid = nextSectionName('mlo');

			uci.add('wireless', 'wifi-iface', sid);
			uci.set('wireless', sid, 'mode', mode);
			uci.set('wireless', sid, 'mlo', '1');
			uci.set('wireless', sid, 'disabled', '1');
			uci.set('wireless', sid, 'device', selectedRadios);
			uci.set('wireless', sid, 'network', defaultNetworks);
			uci.set('wireless', sid, 'encryption', 'sae');
			uci.set('wireless', sid, 'ieee80211w', '2');

			if (mode == 'ap')
				uci.set('wireless', sid, 'ssid', 'OpenWrt-MLO');

			m.addedSection = sid;
			return s.renderMoreOptionsModal(sid);
		};

		s.handleAdd = function(ev) {
			if (ev)
				ev.preventDefault();

			return quickAdd('ap');
		};

		o = s.option(form.DummyValue, '_profile', _('Network name'));
		o.modalonly = false;
		o.textvalue = function(sid) {
			const cfg = uci.get('wireless', sid);
			const mode = cfg.mode == 'sta' ? _('Client') : _('Access Point');
			const security = cfg.encryption == 'sae' ? 'WPA3' : cfg.encryption;
			const details = [ mode, ...uniqueValues(cfg.network), security ].filter(Boolean);
			return E('div', { 'style': 'white-space:normal;overflow-wrap:anywhere' }, [
				E('strong', {}, [ cfg.ssid || sid ]),
				E('div', {}, [ details.join(' · ') ]),
				renderStatus(sid, runtime)
			]);
		};

		o = s.option(form.DummyValue, '_bands', _('Configured bands'));
		o.modalonly = false;
		o.textvalue = function(sid) {
			const names = uniqueValues(optionValue(sid, 'device'));
			const rows = names.map(name =>
				E('div', {}, [ radiosByName[name] ? radioLabel(radiosByName[name]) : name ]));
			if (names.length < 2)
				rows.push(E('em', _('MLO requires at least two radio devices')));
			return E('div', { 'style': 'white-space:normal' }, rows);
		};

		s.tab('general', _('General'));
		s.tab('security', _('Security'));
		s.tab('advanced', _('Advanced'));

		o = s.taboption('general', form.Flag, 'disabled', _('Enabled'));
		o.enabled = '0';
		o.disabled = '1';
		o.default = '0';
		o.rmempty = false;

		o = s.taboption('general', form.Value, 'ssid', _('SSID'));
		o.datatype = 'maxlength(32)';
		o.rmempty = false;
		o.depends('mode', 'ap');
		o.depends('mode', 'sta');

		o = s.taboption('general', form.ListValue, 'mode', _('Mode'));
		o.value('ap', _('Access Point'));
		o.value('sta', _('Client'));
		o.default = 'ap';
		o.rmempty = false;

		o = s.taboption('general', form.MultiValue, 'device', _('Frequency bands'),
			_('Select at least two Wi-Fi 7 radios. Change channels and widths under Network → Wireless.'));
		for (const radio of radios)
			o.value(radio['.name'], document.createTextNode(radioLabel(radio)));
		o.rmempty = false;
		o.renderWidget = function(sid, index, value) {
			const widget = new BandSelect(uniqueValues(value), this.transformChoices(), {
				id: this.cbid(sid),
				widget: 'checkbox',
				orientation: 'vertical',
				multiple: true,
				sort: this.keylist,
				validate: () => this.validate(sid, widget.getValue()),
				disabled: this.readonly ?? this.map.readonly
			});
			const list = widget.render();
			for (const input of list.querySelectorAll('input'))
				input.setAttribute('aria-label', radioLabel(radiosByName[input.value]));
			list.style.display = 'grid';
			list.style.gap = '0.5rem';
			for (const br of list.querySelectorAll('br'))
				br.remove();
			for (const item of list.querySelectorAll('.cbi-checkbox')) {
				item.style.display = 'flex';
				item.style.alignItems = 'center';
				item.style.columnGap = '0.25rem';
			}
			return list;
		};
		o.validate = function(sid, value) {
			const names = uniqueValues(value);
			if (names.length < 2)
				return _('MLO requires at least two radio devices');
			if (names.some(name => !/^EHT/.test(radiosByName[name]?.htmode)))
				return _('Set each selected radio to Wi-Fi 7 (EHT) under Network → Wireless.');
			return true;
		};

		o = s.taboption('general', form.MultiValue, 'network', _('Attached network(s)'),
			_('Logical network names from <code>/etc/config/network</code>, for example <code>lan</code>.'));
		for (let network of networks)
			o.value(network['.name']);
		o.rmempty = true;

		o = s.taboption('general', form.Flag, 'hidden', _('Hide SSID'));
		o.depends('mode', 'ap');

		o = s.taboption('security', form.ListValue, 'encryption', _('Encryption'),
			_('For MLO access points, use WPA3-SAE and require management frame protection.'));
		o.value('sae', _('WPA3-SAE'));
		o.value('sae-mixed', _('WPA2/WPA3 mixed'));
		o.value('psk2', _('WPA2-PSK'));
		o.value('psk-mixed', _('WPA/WPA2 mixed PSK'));
		o.value('owe', _('OWE'));
		o.value('none', _('No encryption'));
		o.validate = function(section_id, value) {
			if (![ 'sae', 'sae-mixed', 'owe' ].includes(value))
				return _('Select WPA3-SAE, WPA2/WPA3 mixed or OWE for MLO.');
			return true;
		};
		o.default = 'sae';
		o.rmempty = false;

		o = s.taboption('security', form.Value, 'key', _('Passphrase'));
		o.password = true;
		o.rmempty = false;
		o.datatype = 'wpakey';
		o.depends('encryption', 'sae');
		o.depends('encryption', 'sae-mixed');
		o.depends('encryption', 'psk2');
		o.depends('encryption', 'psk-mixed');
		o.validate = function(section_id, value) {
			let encryptionOption = this.section.children.find(opt => opt.option == 'encryption');
			let encryption = encryptionOption ? encryptionOption.formvalue(section_id) : optionValue(section_id, 'encryption');

			if ([ 'sae', 'sae-mixed', 'psk2', 'psk-mixed' ].includes(encryption) && !value)
				return _('Passphrase is required for the selected encryption');

			return true;
		};

		o = s.taboption('security', form.ListValue, 'ieee80211w', _('802.11w Management Frame Protection'));
		o.value('0', _('Disabled'));
		o.value('1', _('Optional'));
		o.value('2', _('Required'));
		o.default = '2';
		o.rmempty = false;
		o.depends('encryption', 'sae');
		o.depends('encryption', 'sae-mixed');
		o.depends('encryption', 'psk2');
		o.depends('encryption', 'psk-mixed');
		o.depends('encryption', 'owe');

		o = s.taboption('advanced', form.Value, 'ifname', _('Interface name'),
			_('Optional override. Leave empty to use auto-generated names such as <code>ap-mld0</code> or <code>sta-mld0</code>.'));
		o.datatype = 'netdevname';
		o.placeholder = 'ap-mld0';

		o = s.taboption('advanced', form.Value, 'macaddr', _('MAC address'),
			_('Optional override for the generated interface MAC address.'));
		o.datatype = 'macaddr';

		o = s.taboption('advanced', form.Value, 'bssid', _('BSSID'));
		o.datatype = 'macaddr';
		o.depends('mode', 'sta');

		o = s.taboption('advanced', form.Flag, 'wds', _('Enable WDS / 4-address mode'));
		o.depends('mode', 'ap');
		o.depends('mode', 'sta');

		o = s.taboption('advanced', form.Flag, 'uapsd', _('Enable U-APSD'));
		o.depends('mode', 'ap');

		o = s.taboption('advanced', form.Flag, 'ocv', _('Enable OCV'));
		o.depends('encryption', 'sae');
		o.depends('encryption', 'sae-mixed');
		o.depends('encryption', 'owe');

		o = s.taboption('advanced', form.Flag, 'disassoc_low_ack', _('Disassociate on low ACK'));
		o.depends('mode', 'ap');

		// Keep edit fields out of the overview, including on narrow screens.
		for (const field of s.children)
			if (field.modalonly !== false)
				field.modalonly = true;

		return readRuntime(data[2]).then(states => {
			runtime = states;
			return m.render();
		}).then(nodes => {
			const style = E('style', {}, [
				'@media (max-width: 540px) { .mlo-networks td[data-name="_bands"], ' +
				'.mlo-networks td[data-name="_profile"] { flex-basis: 100% !important; width: 100% !important; text-align: start !important; } }'
			]);
			poll.add(async () => {
				const status = await L.resolveDefault(callLuciWirelessDevices(), null);
				if (!status)
					return;
				runtime = await readRuntime(status);
				for (const cell of nodes.querySelectorAll('[data-mlo-status]')) {
					const sid = cell.dataset.mloStatus;
					if (uci.get('wireless', sid))
						cell.replaceWith(renderStatus(sid, runtime));
				}
			}, 5);
			return E('div', { 'class': 'mlo-networks' }, [ style, nodes ]);
		});
	}
});
