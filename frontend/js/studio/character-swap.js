import {h, clear, toast} from '../ui.js';
import {bufToB64} from '../crypto.js';

const presets = {
  recreate: 'Recreate a photo',
  character: 'Change the character, keep the outfit',
  outfit: 'Change the character and outfit',
  details: 'Match specific details',
  custom: 'Custom edit',
};

// Plain reference images stay in memory while moving between workspaces.
const character = {label: 'Character reference'};
const outfit = {label: 'Outfit reference'};
const detailsByPreset = new Map();
const roles = {
  'Scene / background': 'the environment and background',
  'Pose': 'body pose and gesture',
  'Camera / framing': 'camera angle, crop and framing',
  'Lighting': 'light direction, contrast and shadows',
  'Style / colour': 'visual style and colour treatment',
  'Second character angle': 'another view of the intended character’s identity and proportions',
  'Hair / makeup': 'hairstyle and makeup',
  'Outfit detail': 'garment details',
  'Shoes': 'footwear',
  'Accessory': 'the accessory',
  'Prop': 'the prop',
  'Custom detail': '',
};
const usesCharacter = preset => ['character', 'outfit'].includes(preset);

export function swapRequest(preset, source, identity, clothing, extras, hasLora, custom) {
  if (!source) throw new Error('Add the source photo you want to recreate.');
  const images = [source];
  const instructions = ['Use <image1> as the source photo. Keep its framing, pose, lighting and setting except where a specifically assigned reference or custom instruction changes them.'];
  if (usesCharacter(preset)) {
    if (!identity && !hasLora) throw new Error('Add a character reference or enable your character LoRA in Manage LoRAs.');
    if (identity) images.push(identity);
    instructions.push(identity
      ? 'Replace the person with the character from <image2>. Use that image for identity and proportions only.'
      : 'Replace the person with the character represented by the active character LoRA.');
    if (preset === 'character') instructions.push('Keep the complete outfit from <image1>, including its colour, fabric and accessories.');
    else {
      if (!clothing) throw new Error('Add the outfit reference.');
      images.push(clothing);
      instructions.push('Dress the replacement character in the outfit from <image' + images.length + '>. Preserve its cut, colours and fabric.');
    }
  } else if (preset === 'recreate') instructions.push('Recreate the subject, expression, clothing and composition of the source photograph.');
  if (preset === 'details' && !extras.some(item => item.image)) throw new Error('Add a labelled detail reference to match.');
  for (const item of extras) {
    if (!item.image) continue;
    const role = roles[item.role];
    if (!role && !item.label.trim()) throw new Error('Describe the custom detail to match.');
    const purpose = [role, item.label.trim()].filter(Boolean).join(' — ');
    images.push(item.image);
    instructions.push('Use <image' + images.length + '> for this detail only: ' + purpose + '.');
  }
  if (images.length > 10) throw new Error('Use up to 10 images, including the source photo.');
  if (preset === 'custom' && !custom.trim()) throw new Error('Describe the custom edit.');
  if (custom.trim()) instructions.push(custom.trim());
  return {images, prompt: instructions.join('\n')};
}

export function characterSwap(initial, persist, pickAsset, source) {
  const preset = h('select', {'aria-label': 'Swap preset', onchange: () => { draw(); persist(); }},
    Object.entries(presets).map(([value, label]) => h('option', {value}, label)));
  preset.value = Object.hasOwn(presets, initial) ? initial : 'character';
  const slots = h('div', {class: 'swap-slots'});
  const element = h('label', {class: 'field'}, h('span', {}, 'Workflow preset'), preset);
  const add = h('button', {class: 'btn ghost small', onclick: () => { details.push({role: 'Accessory', label: ''}); draw(); }}, 'Add reference');
  const count = h('small', {class: 'muted', role: 'status'});
  const references = h('div', {class: 'field'}, slots, h('div', {class: 'row gap'}, add, count));
  let pending = 0;
  let details;
  function referenceCount() {
    return Number(!!source()) + Number(usesCharacter(preset.value) && !!character.image) +
      Number(preset.value === 'outfit' && !!outfit.image) + details.filter(item => item.image).length;
  }
  function slot(item, extra) {
    const file = h('input', {type: 'file', accept: 'image/png,image/jpeg,image/webp',
      'aria-label': extra ? 'Detail reference image' : item.label});
    const assign = async (bytes, name, mime) => {
      if (bytes.byteLength > 32 * 1024 * 1024) throw new Error('Choose an image under 32 MB.');
      const blob = new Blob([bytes], {type: mime});
      const url = URL.createObjectURL(blob);
      try {
        const probe = new Image();
        probe.src = url;
        await probe.decode();
        if (probe.naturalWidth * probe.naturalHeight > 64000000) throw new Error('Image has too many pixels.');
        if (!item.image && referenceCount() + Number(!source()) >= 10) throw new Error('Remove a reference before adding another image.');
        if (item.image) URL.revokeObjectURL(item.image.url);
        item.image = {b64: bufToB64(bytes), url, name};
      } catch (e) { URL.revokeObjectURL(url); throw e; }
      draw();
    };
    file.onchange = async () => {
      const f = file.files[0];
      if (!f) return;
      pending++;
      try {
        if (f.size > 32 * 1024 * 1024) throw new Error('Choose an image under 32 MB.');
        await assign(await f.arrayBuffer(), f.name, f.type);
      } catch (e) { toast(e.message, 'error'); }
      finally { pending--; }
    };
    const title = extra ? h('div', {class: 'field'},
      h('select', {'aria-label': 'Reference role', onchange: e => { item.role = e.target.value; draw(); }},
        Object.keys(roles).map(role => h('option', {value: role, selected: item.role === role}, role))),
      h('input', {type: 'text', value: item.label, maxlength: 100,
        placeholder: item.role === 'Custom detail' ? 'What should match this image?' : 'Specific detail (optional)',
        'aria-label': 'Detail to match', oninput: e => { item.label = e.target.value; }})) : h('strong', {}, item.label);
    const remove = h('button', {class: 'btn ghost small', onclick: () => {
      if (item.image) URL.revokeObjectURL(item.image.url);
      delete item.image;
      if (extra) details.splice(details.indexOf(item), 1);
      draw();
    }}, 'Remove');
    return h('div', {class: 'card swap-slot'}, title,
      item === character ? h('small', {class: 'muted'}, 'Use a portrait, a character LoRA, or both.') : null,
      item.image ? h('img', {class: 'reference-thumb', src: item.image.url, alt: item.image.name}) : null,
      file, h('div', {class: 'row gap'},
        h('button', {class: 'btn ghost small', onclick: () => pickAsset(assign)}, 'Choose from Library'),
        extra || item.image ? remove : null));
  }
  function draw() {
    const mode = preset.value;
    if (!detailsByPreset.has(mode)) detailsByPreset.set(mode, []);
    details = detailsByPreset.get(mode);
    if (mode === 'details' && !details.length) details.push({role: 'Second character angle', label: ''});
    clear(slots);
    if (usesCharacter(mode)) slots.append(slot(character, false));
    if (mode === 'outfit') slots.append(slot(outfit, false));
    for (const item of details) slots.append(slot(item, true));
    count.textContent = referenceCount() + ' of 10 images';
    add.disabled = details.length + 1 + Number(usesCharacter(mode) && !!character.image) + Number(mode === 'outfit') >= 10;
  }
  draw();
  return {element, references, refresh: draw, preset: () => preset.value, request(source, loras, custom) {
    if (pending) throw new Error('Wait for the reference image to finish loading.');
    return swapRequest(preset.value, source, character.image, outfit.image, details, loras.some(l => l.strength !== 0), custom);
  }};
}
