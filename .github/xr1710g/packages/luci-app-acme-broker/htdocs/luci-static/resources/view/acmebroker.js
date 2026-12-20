// SPDX-License-Identifier: Apache-2.0
'use strict';
'require view';
'require form';
'require uci';
'require fs';
'require poll';
'require ui';

const app = 'acmebroker';

async function status() {
	const data = await L.resolveDefault(fs.read('/tmp/acmebroker.json'), '');
	const snapshot = data ? JSON.parse(data) : {};
	const active = Math.abs(Date.now() / 1000 - snapshot.Updated) < 120;
	const labels = { 'acme-dns': 'acme-dns', hook: _('Local DNS hook'), online: _('DNS writer online'), waiting: _('Waiting for DNS writer') };
	const expires = snapshot.Expires ? new Date(snapshot.Expires * 1000).toLocaleString() : '—';
	const host = uci.get(app, 'main', 'router');
	const nodes = [
		E('h3', {}, [ host || _('Router certificate') ]),
		E('p', {}, [ _('Expires'), ' · ', expires ]),
		E('p', {}, [ active ? labels[snapshot.Backend] : _('Service offline') ])
	];
	if (host)
		nodes.push(E('p', {}, [ 'HTTPREQ_ENDPOINT', ' ', E('code', { style: 'overflow-wrap:anywhere' }, [ 'https://' + host + ':9443' ]) ]));
	if (snapshot.Events?.length)
		nodes.push(E('details', {}, [
			E('summary', _('Recent requests')),
			E('pre', { style: 'white-space:pre-wrap;overflow-wrap:anywhere' }, [ snapshot.Events.join('\n') ])
		]));
	return E('div', { 'class': 'cbi-section' }, nodes);
}

function hex(bytes) {
	return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

return view.extend({
	load() {
		return uci.load(app);
	},
	async render() {
		const m = new form.Map(app, _('Certificate management'),
			_('Clients keep their private keys. Authorize only trusted devices. DNS validation for a name also permits a wildcard directly below that name.'));
		let s = m.section(form.NamedSection, 'main', 'service', _('DNS validation'));
		s.addremove = false;
		let o = s.option(form.Flag, 'enabled', _('Enable service'));
		o.rmempty = false;
		o = s.option(form.Value, 'listen', _('LAN IPv4 address'));
		o.datatype = 'ip4addr(\"nomask\")';
		o.rmempty = false;
		o = s.option(form.Value, 'zone', _('Allowed domain suffix'));
		o.datatype = 'hostname';
		o.rmempty = false;
		o = s.option(form.Value, 'router', _('Router hostname'));
		o.datatype = 'hostname';
		o.rmempty = false;
		o = s.option(form.Value, 'proxy', _('Local HTTP proxy'));
		o.placeholder = 'http://127.0.0.1:7890';
		o.validate = (sid, v) => !v || /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(v) || _('Use a loopback HTTP proxy.');
		o = s.option(form.Flag, 'renew', _('Renew router certificate'),
			_('Requires a DNS writer. Checks every 12 hours and renews during the final 30 days.'));
		o.rmempty = false;

		s = m.section(form.GridSection, 'grant', _('Client permissions'));
		s.anonymous = true;
		s.addremove = true;
		s.addbtntitle = _('Authorize client');
		o = s.option(form.Flag, 'enabled', _('Enabled'));
		o.rmempty = false;
		o.default = '0';
		o = s.option(form.Value, 'client', _('Client ID'));
		o.rmempty = false;
		o.validate = (sid,v) => /^[a-zA-Z0-9_-]{1,48}$/.test(v) &&
			!uci.sections(app, 'grant').some(g => g['.name'] != sid && g.client == v) || _('Choose a unique client ID using letters, numbers, hyphens or underscores.');
		o = s.option(form.Value, 'domain', _('Authorized hostname'));
		o.rmempty = false;
		o.datatype = 'hostname';
		o.validate = (sid,v) => v && v == v.toLowerCase() && v.endsWith('.' + uci.get(app, 'main', 'zone')) &&
			v != uci.get(app, 'main', 'router') && !uci.sections(app, 'grant').some(g => g['.name'] != sid && g.domain == v) ||
			_('Enter a unique subdomain other than the router hostname.');
		o = s.option(form.Value, 'digest', _('Credential fingerprint'));
		o.modalonly = true;
		o.rmempty = false;
		o.validate = (sid,v) => /^[a-f0-9]{64}$/.test(v) || _('Generate a client password first.');
		o = s.option(form.Button, '_generate', _('Client password'),
			_('Copy the generated password now. Only its SHA-256 fingerprint is stored. Applying the change replaces the old password.'));
		o.modalonly = true;
		o.inputtitle = _('Generate password');
		o.inputstyle = 'action';
		o.onclick = async function(ev, sid) {
			const box = ev.currentTarget;
			if (!window.crypto?.subtle)
				return ui.addNotification(null, E('p', _('Open LuCI over HTTPS.')));
			const password = hex(crypto.getRandomValues(new Uint8Array(32)));
			const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(password));
			const field = this.section.children.find(c => c.option == 'digest').getUIElement(sid);
			field.setValue(hex(new Uint8Array(digest)));
			field.triggerValidation();
			const parent = box.closest('.cbi-value-field');
			parent.querySelector('[data-secret]')?.remove();
			parent.appendChild(E('input', { 'data-secret': '1', readonly: true, value: password,
				autocomplete: 'off', 'aria-label': _('Client password'), click: e => e.target.select() }));
		};
		const info = await status();
		const panel = E('div', {}, [ info ]);
		poll.add(async () => {
			const next = await status();
			if (panel.querySelector('details[open]'))
				next.querySelector('details')?.setAttribute('open', '');
			panel.replaceChildren(next);
		}, 30);
		return E('div', {}, [ panel, await m.render() ]);
	}
});
