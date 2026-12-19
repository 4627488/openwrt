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
	let bits = [radio['.name']];

	if (radio.band)
		bits.push(radio.band);

	if (radio.channel)
		bits.push(_('channel %s').format(radio.channel));

	return bits.join(' | ');
}

function radioMap(radios) {
	let out = {};

	for (let radio of radios)
		out[radio['.name']] = radio;

	return out;
}

function renderBadge(label) {
	return E('span', { 'class': 'ifacebadge' }, label);
}

function renderMetaLine(label, value) {
	return E('div', {}, [ E('strong', {}, label), ' ', value ]);
}

function compactChildren(items) {
	return items.filter(item => item !== null && item !== undefined && item !== false);
}

function renderJoinedValues(values, mapper) {
	let out = [];

	for (let i = 0; i < values.length; i++) {
		if (i > 0)
			out.push(', ');

		out.push(mapper(values[i], i));
	}

	return out;
}

function replaceNode(oldNode, newNode) {
	if (oldNode && oldNode.parentNode)
		oldNode.parentNode.replaceChild(newNode, oldNode);
}

function stationKey(station) {
	if (typeof(station) == 'string')
		return station.toLowerCase();

	if (!station || typeof(station) != 'object')
		return null;

	return (station.mac || station.addr || station.mld_addr || station.mldAddr ||
		station.address || JSON.stringify(station)).toLowerCase();
}

function flattenWirelessStatus(status) {
	let runtime = {
		radios: [],
		sections: {},
		activeMldIfnames: []
	};

	for (let radioName in status || {}) {
		let radio = status[radioName] || {};
		let cfg = radio.config || {};

		runtime.radios.push({
			name: radioName,
			up: !!radio.up,
			band: cfg.band,
			channel: cfg.channel
		});

		for (let iface of L.toArray(radio.interfaces)) {
			let sid = iface.section;
			let ifaceCfg = iface.config || {};
			let info;

			if (!sid)
				continue;

			info = runtime.sections[sid] || {
				ifnames: [],
				radios: [],
				up: false,
				stations: 0,
				stationMap: {},
				mode: null,
				ssid: null,
				encryption: null,
				mldDetected: false
			};

			if (iface.ifname && info.ifnames.indexOf(iface.ifname) < 0)
				info.ifnames.push(iface.ifname);

			if (info.radios.indexOf(radioName) < 0)
				info.radios.push(radioName);

			info.up = info.up || !!radio.up;
			info.mode = info.mode || ifaceCfg.mode;
			info.ssid = info.ssid || ifaceCfg.ssid;
			info.encryption = info.encryption || ifaceCfg.encryption;
			info.mldDetected = info.mldDetected ||
				(iface.ifname && iface.ifname.indexOf('-mld') > -1) ||
				uniqueValues(ifaceCfg.device).length > 1;

			for (let station of L.toArray(iface.stations)) {
				let key = stationKey(station);

				if (key)
					info.stationMap[key] = true;
			}

			info.stations = Object.keys(info.stationMap).length;

			runtime.sections[sid] = info;

			if (iface.ifname && iface.ifname.indexOf('-mld') > -1 && runtime.activeMldIfnames.indexOf(iface.ifname) < 0)
				runtime.activeMldIfnames.push(iface.ifname);
		}
	}

	runtime.radios.sort((a, b) => L.naturalCompare(a.name, b.name));
	runtime.activeMldIfnames.sort(L.naturalCompare);

	return runtime;
}

function enrichRuntimeStations(runtime) {
	let tasks = [];

	for (let sectionName in runtime.sections) {
		let info = runtime.sections[sectionName];

		info.stationMap = {};
		info.stations = 0;

		for (let ifname of info.ifnames) {
			tasks.push(
				L.resolveDefault(callIwinfoAssoclist(ifname, null), []).then(function(stations) {
					for (let station of L.toArray(stations)) {
						let key = stationKey(station);

						if (key)
							info.stationMap[key] = true;
					}

					info.stations = Object.keys(info.stationMap).length;
				})
			);
		}
	}

	return Promise.all(tasks).then(function() {
		return runtime;
	});
}

function collectSummary(runtime, radios) {
	let sections = uci.sections('wireless', 'wifi-iface');
	let summary = {
		totalIfaces: sections.length,
		mloIfaces: 0,
		enabledIfaces: 0,
		invalidMlo: 0,
		activeMlo: 0,
		customIfname: 0,
		warnings: []
	};

	for (let section of sections) {
		let devices = uniqueValues(section.device);
		let isMlo = section.mlo == '1' || devices.length > 1;
		let runtimeInfo = runtime.sections[section['.name']];

		if (section.disabled != '1')
			summary.enabledIfaces++;

		if (!isMlo)
			continue;

		summary.mloIfaces++;

		if (devices.length < 2)
			summary.invalidMlo++;

		if (section.ifname)
			summary.customIfname++;

		if (runtimeInfo && (runtimeInfo.mldDetected || runtimeInfo.ifnames.length))
			summary.activeMlo++;
	}

	if (radios.length < 2)
		summary.warnings.push(_('Only one radio is configured. MLO needs at least two radios.'));

	if (!summary.totalIfaces)
		summary.warnings.push(_('No wireless interfaces are configured yet.'));
	else if (!summary.mloIfaces)
		summary.warnings.push(_('No MLO-enabled wireless interface is configured yet.'));

	if (summary.invalidMlo)
		summary.warnings.push(_('%d MLO interface(s) still have fewer than two radios selected.').format(summary.invalidMlo));

	if (summary.mloIfaces && !runtime.activeMldIfnames.length)
		summary.warnings.push(_('MLO is configured, but no active runtime MLD interface is currently reported.'));

	if (summary.customIfname)
		summary.warnings.push(_('%d MLO interface(s) override the auto-generated MLD ifname.').format(summary.customIfname));

	return summary;
}

function renderMetric(label, value) {
	return E('div', { 'class': 'tr' }, [
		E('div', { 'class': 'td left' }, label),
		E('div', { 'class': 'td left' }, value)
	]);
}

function renderSummaryBox(runtime, summary, addApMlo, addStaMlo, refreshStatus) {
	let warningList = summary.warnings.length
		? E('ul', { 'class': 'alert-message warning' },
			summary.warnings.map(w => E('li', {}, w)))
		: E('div', {},
			_('Runtime detection looks healthy. Auto-generated MLD names appear as <code>ap-mldX</code> or <code>sta-mldX</code>.'));

		return E('div', {
			'class': 'cbi-section',
			'data-mlo-summary-box': '1'
		}, [
			E('h3', _('MLO Overview')),
			E('div', {
				'class': 'table'
			}, [
			renderMetric(_('Configured radios'), String(runtime.radios.length)),
			renderMetric(_('Wireless interfaces'), String(summary.totalIfaces)),
			renderMetric(_('MLO-enabled'), String(summary.mloIfaces)),
			renderMetric(_('Active MLD ifnames'), runtime.activeMldIfnames.length ? runtime.activeMldIfnames.join(', ') : _('none'))
		]),
		E('div', {
			'class': 'cbi-section-create'
		}, [
			E('button', {
				'class': 'cbi-button cbi-button-add',
				'click': function(ev) {
					ev.preventDefault();
					return addApMlo();
				}
			}, _('Quick Add AP MLO')),
			E('button', {
				'class': 'cbi-button',
				'click': function(ev) {
					ev.preventDefault();
					return addStaMlo();
				}
			}, _('Quick Add STA MLO')),
			E('button', {
				'class': 'cbi-button',
				'click': function(ev) {
					ev.preventDefault();
					return refreshStatus();
				}
			}, _('Refresh Runtime Status'))
		]),
		warningList
	]);
}

function renderSectionOverview(section_id, radiosByName) {
	let cfg = uci.get('wireless', section_id) || {};
	let devices = uniqueValues(cfg.device);
	let networks = uniqueValues(cfg.network);
	let issues = [];

	if (cfg.mlo == '1' && devices.length < 2)
		issues.push(E('div', { 'class': 'alert-message warning' }, _('Needs at least two radios')));

	if (cfg.mlo == '1' && cfg.mode == 'ap' && ![ 'sae', 'sae-mixed', 'owe' ].includes(cfg.encryption))
		issues.push(E('div', { 'class': 'alert-message warning' }, _('AP MLO is usually paired with WPA3-SAE or OWE')));

	if (cfg.mlo == '1' && cfg.ifname && cfg.ifname.indexOf('mld') < 0)
		issues.push(E('div', { 'class': 'alert-message warning' }, _('Custom ifname overrides the default ap-mldX / sta-mldX naming')));

		return E('div', {
			'data-mlo-overview-section': section_id
		}, [
			E('div', {}, [
			renderBadge(cfg.mlo == '1' ? _('MLO') : _('Single-link')),
			renderBadge((cfg.mode || 'ap').toUpperCase()),
			renderBadge(cfg.disabled == '1' ? _('Disabled') : _('Enabled'))
			]),
			renderMetaLine(_('SSID'), cfg.ssid ? document.createTextNode(cfg.ssid) : E('em', _('unset'))),
			renderMetaLine(_('Radios'), devices.length
				? renderJoinedValues(devices, dev => radiosByName[dev] ? radioLabel(radiosByName[dev]) : dev)
				: E('em', _('none'))),
			renderMetaLine(_('Networks'), networks.length ? networks.join(', ') : E('em', _('none'))),
			renderMetaLine(_('Security'), cfg.encryption || E('em', _('unset'))),
			issues
	]);
}

function renderRuntimeCell(section_id, runtime) {
	let cfg = uci.get('wireless', section_id) || {};
	let state = runtime.sections[section_id];

	if (cfg.disabled == '1') {
		return E('div', {
			'data-mlo-runtime-section': section_id
		}, [
			renderBadge(_('Disabled')),
			E('div', {}, _('Section is disabled in UCI'))
		]);
	}

	if (!state) {
		return E('div', {
			'data-mlo-runtime-section': section_id
		}, [
			renderBadge(_('No runtime state')),
			E('div', {}, _('No active interface was reported yet')),
			cfg.mlo == '1'
				? E('div', {}, _('Save & Apply, then verify driver support if this persists'))
				: null
		]);
	}

	return E('div', {
		'data-mlo-runtime-section': section_id
	}, [
		E('div', {}, compactChildren([
			renderBadge(state.up ? _('Active') : _('Present')),
			state.mldDetected ? renderBadge(_('MLD runtime')) : null
		])),
		renderMetaLine(_('ifname'), state.ifnames.length ? state.ifnames.join(', ') : E('em', _('unknown'))),
		renderMetaLine(_('Runtime radios'), state.radios.join(', ')),
		renderMetaLine(_('Stations'), String(state.stations))
	]);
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
		let initialStatus = data[2] || {};
		let radios = uci.sections('wireless', 'wifi-device');
		let networks = uci.sections('network', 'interface');
		let radiosByName = radioMap(radios);
		let runtime = flattenWirelessStatus(initialStatus);
		let summary = collectSummary(runtime, radios);
		let quickAdd;
		let refreshRuntime;

		m = new form.Map('wireless', _('Wi-Fi MLO'));

		s = m.section(form.GridSection, 'wifi-iface', _('Wireless Interfaces'));
		s.anonymous = true;
		s.addremove = true;
		s.sortable = false;
		s.nodescriptions = true;
		s.addbtntitle = _('Add MLO-ready interface');
		s.modaltitle = _('Edit wireless interface');
		s.sectiontitle = function(section_id) {
			return optionValue(section_id, 'ssid') ||
				optionValue(section_id, 'ifname') ||
				section_id;
		};

		/* 802.11s mesh backhaul interfaces are managed exclusively
		 * from Network -> Wireless; never expose them to the AP/STA
		 * editor on this page. */
		s.filter = function(section_id) {
			return [ 'ap', 'sta' ].includes(optionValue(section_id, 'mode')) &&
				(optionValue(section_id, 'mlo') == '1' ||
				 uniqueValues(optionValue(section_id, 'device')).length > 1);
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

		o = s.option(form.DummyValue, '_overview', _('Profile'));
		o.modalonly = false;
		o.textvalue = function(section_id) {
			return renderSectionOverview(section_id, radiosByName);
		};

		o = s.option(form.DummyValue, '_runtime', _('Runtime'));
		o.modalonly = false;
		o.textvalue = function(section_id) {
			return renderRuntimeCell(section_id, runtime);
		};

		s.tab('general', _('General'));
		s.tab('security', _('Security'));
		s.tab('advanced', _('Advanced'));

		o = s.taboption('general', form.Flag, 'disabled', _('Enabled'));
		o.enabled = '0';
		o.disabled = '1';
		o.default = '0';
		o.rmempty = false;

		o = s.taboption('general', form.Flag, 'mlo', _('Enable MLO'),
			_('When enabled, this <code>wifi-iface</code> spans multiple radios through a multi-value <code>device</code> list.'));
		o.default = o.enabled;
		o.rmempty = false;

		o = s.taboption('general', form.ListValue, 'mode', _('Mode'));
		o.value('ap', _('Access Point'));
		o.value('sta', _('Client'));
		o.default = 'ap';
		o.rmempty = false;

		o = s.taboption('general', form.MultiValue, 'device', _('Radio devices'),
			_('Select one radio for normal Wi-Fi, or two or more radios for MLO.'));
		for (let radio of radios)
			o.value(radio['.name'], radioLabel(radio));
		o.rmempty = false;
		o.widget = 'select';
		o.validate = function(section_id, value) {
			let values = uniqueValues(value);
			let mloOption = this.section.children.find(opt => opt.option == 'mlo');
			let mloEnabled = mloOption ? mloOption.formvalue(section_id) : optionValue(section_id, 'mlo');

			if (!values.length)
				return _('Select at least one radio device');

			if (mloEnabled == '1' && values.length < 2)
				return _('MLO requires at least two radio devices');

			return true;
		};

		o = s.taboption('general', form.MultiValue, 'network', _('Attached network(s)'),
			_('Logical network names from <code>/etc/config/network</code>, for example <code>lan</code>.'));
		for (let network of networks)
			o.value(network['.name']);
		o.rmempty = true;
		o.widget = 'select';
		o.modalonly = true;

		o = s.taboption('general', form.Value, 'ssid', _('SSID'));
		o.datatype = 'maxlength(32)';
		o.rmempty = false;
		o.depends('mode', 'ap');
		o.depends('mode', 'sta');

		o = s.taboption('general', form.Flag, 'hidden', _('Hide SSID'));
		o.depends('mode', 'ap');
		o.modalonly = true;

		o = s.taboption('security', form.ListValue, 'encryption', _('Encryption'),
			_('For MLO access points, use WPA3-SAE and require management frame protection.'));
		o.value('sae', _('WPA3-SAE'));
		o.value('sae-mixed', _('WPA2/WPA3 mixed'));
		o.value('psk2', _('WPA2-PSK'));
		o.value('psk-mixed', _('WPA/WPA2 mixed PSK'));
		o.value('owe', _('OWE'));
		o.value('none', _('No encryption'));
		o.validate = function(section_id, value) {
			const flag = this.section.children.find(opt => opt.option == 'mlo');
			if (flag.formvalue(section_id) == '1' && ![ 'sae', 'sae-mixed', 'owe' ].includes(value))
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
		o.modalonly = true;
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
		o.modalonly = true;

		o = s.taboption('advanced', form.Value, 'ifname', _('Interface name'),
			_('Optional override. Leave empty to use auto-generated names such as <code>ap-mld0</code> or <code>sta-mld0</code>.'));
		o.datatype = 'netdevname';
		o.placeholder = 'ap-mld0';
		o.modalonly = true;

		o = s.taboption('advanced', form.Value, 'macaddr', _('MAC address'),
			_('Optional override for the generated interface MAC address.'));
		o.datatype = 'macaddr';
		o.modalonly = true;

		o = s.taboption('advanced', form.Value, 'bssid', _('BSSID'));
		o.datatype = 'macaddr';
		o.depends('mode', 'sta');
		o.modalonly = true;

		o = s.taboption('advanced', form.Flag, 'wds', _('Enable WDS / 4-address mode'));
		o.depends('mode', 'ap');
		o.depends('mode', 'sta');
		o.modalonly = true;

		o = s.taboption('advanced', form.Flag, 'uapsd', _('Enable U-APSD'));
		o.depends('mode', 'ap');
		o.modalonly = true;

		o = s.taboption('advanced', form.Flag, 'ocv', _('Enable OCV'));
		o.depends('encryption', 'sae');
		o.depends('encryption', 'sae-mixed');
		o.depends('encryption', 'owe');
		o.modalonly = true;

		o = s.taboption('advanced', form.Flag, 'disassoc_low_ack', _('Disassociate on low ACK'));
		o.depends('mode', 'ap');
		o.modalonly = true;

		refreshRuntime = function(nodes) {
			return L.resolveDefault(callLuciWirelessDevices(), {}).then(function(status) {
				let nextRuntime = flattenWirelessStatus(status);
				return enrichRuntimeStations(nextRuntime).then(function(nextRuntime) {
					let nextSummary = collectSummary(nextRuntime, radios);
					let summaryNode = nodes.querySelector('[data-mlo-summary-box="1"]');
					let nextSummaryNode = renderSummaryBox(nextRuntime, nextSummary,
						function() { return quickAdd('ap'); },
						function() { return quickAdd('sta'); },
						function() { return refreshRuntime(nodes); });

					runtime = nextRuntime;
					summary = nextSummary;

					replaceNode(summaryNode, nextSummaryNode);

					uci.sections('wireless', 'wifi-iface').forEach(function(section) {
						let overviewNode = nodes.querySelector('[data-mlo-overview-section="%s"]'.format(section['.name']));
						let rowNode = nodes.querySelector('[data-mlo-runtime-section="%s"]'.format(section['.name']));

						if (overviewNode)
							replaceNode(overviewNode, renderSectionOverview(section['.name'], radiosByName));

						if (rowNode)
							replaceNode(rowNode, renderRuntimeCell(section['.name'], runtime));
					});
				});
			});
		};

		return m.render().then(function(nodes) {
			nodes.insertBefore(renderSummaryBox(runtime, summary,
				function() { return quickAdd('ap'); },
				function() { return quickAdd('sta'); },
				function() { return refreshRuntime(nodes); }),
			nodes.firstChild);

			if (uci.sections('wireless', 'wifi-iface').some(w => w.mode == 'mesh'))
				nodes.insertBefore(E('div', { 'class': 'alert-message notice' },
					E('p', _('802.11s mesh backhaul interfaces are hidden on this page. Manage them from Network - Wireless.'))),
					nodes.firstChild);

			return refreshRuntime(nodes).then(function() {
				poll.add(function() {
					return refreshRuntime(nodes);
				}, 5);

				return nodes;
			});
		});
	}
});
