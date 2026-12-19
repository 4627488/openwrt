'use strict';
'require view';
'require form';
'require uci';

return view.extend({
	load() {
		return uci.load('xrfan');
	},

	render() {
		const map = new form.Map('xrfan', _('Fan control'));
		const section = map.section(form.NamedSection, 'settings', 'fan');
		const profile = section.option(form.ListValue, 'profile', _('Automatic cooling'));
		profile.value('stock', _('OpenWrt default'));
		profile.value('quiet', _('Quiet (full speed at 85 °C)'));
		profile.value('performance', _('Performance (full speed at 75 °C)'));
		profile.default = 'stock';
		profile.rmempty = false;

		return map.render().then(node => {
			node.appendChild(E('a', { 'href': L.url('admin', 'dashboard') },
				_('View temperatures and fan speeds on the dashboard')));
			return node;
		});
	}
});
