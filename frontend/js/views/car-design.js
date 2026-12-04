// Optional automotive details become instructions for the same Qwen image request.
import { h } from '../ui.js';

export function carDesign(saved, onChange) {
  const fields = [
    ['body', 'Body style', ['Sports coupé', 'Grand tourer', 'Hot hatch', 'Off-roader', 'Race prototype']],
    ['finish', 'Paint finish', ['Metallic', 'Pearlescent', 'Satin', 'Gloss', 'Exposed carbon']],
    ['wheels', 'Wheel design', ['Forged multi-spoke', 'Five-spoke alloys', 'Aero discs', 'Wire wheels', 'Steel rally wheels']],
    ['angle', 'Camera angle', ['Front three-quarter', 'Rear three-quarter', 'Side profile', 'Low tracking shot', 'Interior detail']],
    ['scene', 'Location', ['Cyclorama studio', 'Mountain pass', 'Race paddock', 'City at night', 'Coastal road']],
    ['light', 'Lighting', ['Softbox reflections', 'Golden hour', 'Overcast daylight', 'Hard flash', 'Neon reflections']],
  ];
  const inputs = new Map();
  const element = h('fieldset', { class: 'car-design' }, h('legend', {}, 'Design & photography'));
  for (const [key, label, options] of fields) {
    const input = h('select', { onchange: onChange }, h('option', { value: '' }, 'Unspecified'),
      options.map(option => h('option', { value: option }, option)));
    input.value = saved?.[key] || '';
    inputs.set(key, input);
    element.append(h('label', { class: 'field' }, h('span', {}, label), input));
  }
  return {
    element,
    values: () => Object.fromEntries([...inputs].map(([key, input]) => [key, input.value])),
    prompt(description, editing) {
      const details = fields.filter(([key]) => inputs.get(key).value)
        .map(([key, label]) => label + ': ' + inputs.get(key).value + '.');
      if (!description.trim() && !details.length) return '';
      return [editing ? 'Edit the reference vehicle photograph. Preserve details outside the requested changes.' :
        'Create a photograph of an original car design.', description.trim(), ...details].filter(Boolean).join(' ');
    },
  };
}
