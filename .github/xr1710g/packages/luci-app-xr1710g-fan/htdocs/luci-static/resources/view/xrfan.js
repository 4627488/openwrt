'use strict';
'require view';
'require form';
'require rpc';
'require poll';

const status = rpc.declare({ object: 'xr1710g.fan', method: 'status', expect: { '': {} } });

return view.extend({
	render: function() {
		const map = new form.Map('xrfan', _('Fan control'));
		const section = map.section(form.NamedSection, 'settings', 'fan');
		const profile = section.option(form.ListValue, 'profile', _('Automatic cooling'));
		profile.value('stock', _('OpenWrt default'));
		profile.value('quiet', _('Quiet (full speed at 85 °C)'));
		profile.value('performance', _('Performance (full speed at 75 °C)'));
		profile.rmempty = false;

		const info = E('p', { 'class': 'cbi-section-descr' });
		function refresh() {
			return L.resolveDefault(status(), {}).then(function(data) {
				const values = [];
				if (data.pwm1_enable != null)
					values.push(data.pwm1_enable == 2 ? _('Automatic') : _('Manual'));
				if (data.fan1_input != null)
					values.push(data.fan1_input + ' RPM');
				if (data.pwm1 != null)
					values.push('PWM ' + Math.round(100 * data.pwm1 / 255) + '%');
				for (let i = 1; i <= 4; i++) {
					const t = data['temp' + i + '_input'];
					if (t != null)
						values.push('T' + i + ' ' + (t / 1000).toFixed(1) + ' °C');
				}
				info.textContent = values.join(' · ') || _('Sensor unavailable');
			});
		}

		return map.render().then(function(node) {
			node.appendChild(info);
			poll.add(refresh, 5);
			return refresh().then(function() { return node; });
		});
	}
});
