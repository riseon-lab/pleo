import {h, clear, toast} from '../ui.js';
import {bufToB64} from '../crypto.js';

const presets = {
  recreate: 'Recreate a photo',
  character: 'Change the character, keep the outfit',
  outfit: 'Change the character and outfit',
  compose: 'Build from character, outfit and pose',
  details: 'Match specific details',
  custom: 'Custom edit',
};

// Plain reference images stay in memory while moving between workspaces.
const character = {label: 'Character reference'};
const outfit = {label: 'Outfit reference'};
const pose = {label: 'Pose reference'};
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
const usesSource = preset => preset !== 'compose';
const usesCharacter = preset => ['character', 'outfit', 'compose'].includes(preset);
const usesOutfit = preset => ['outfit', 'compose'].includes(preset);

export function swapRequest(preset, {source, identity, clothing, posture, extras, hasLora, custom}) {
  const images = [];
  const instructions = [];
  function useImage(image) {
    return '<image' + images.push(image) + '>';
  }

  if (usesSource(preset)) {
    if (!source) throw new Error('Add the source photo you want to recreate.');
    instructions.push('Use ' + useImage(source) + ' as the source photo. Keep its framing, pose, lighting and setting except where a specifically assigned reference or custom instruction changes them.');
  } else {
    instructions.push('Create a new photograph of one cohesive character using the assigned references.');
  }

  if (usesCharacter(preset)) {
    if (!identity && !hasLora) throw new Error('Add a character reference or enable your character LoRA in Manage LoRAs.');
    const characterSource = identity ? 'the character in ' + useImage(identity) : 'the character represented by the active character LoRA';
    if (usesSource(preset)) instructions.push('Replace the entire person in <image1> with ' + characterSource + '. Use the source person as a guide for pose and placement.');
    else instructions.push('Depict ' + characterSource + '.');
    if (identity) instructions.push('Use the character reference for identity and physique only.');
    instructions.push('Match the intended character across the face, hair, skin tone, build and every visible body part. Use natural anatomy and consistent proportions across the whole person.');
    if (preset === 'character') {
      instructions.push('Keep the complete outfit from <image1>, including its colour, fabric and accessories. Fit the garments naturally to the replacement character’s build and pose.');
    } else {
      if (!clothing) throw new Error('Add the outfit reference.');
      instructions.push('Use ' + useImage(clothing) + ' for the outfit only. Preserve the garment cut, colour, fabric and details, and fit the outfit naturally to the intended character.');
    }
  } else if (preset === 'recreate') {
    instructions.push('Recreate the subject, expression, clothing and composition of the source photograph.');
  }
  if (preset === 'compose') {
    if (!posture) throw new Error('Add a pose reference.');
    instructions.push('Use ' + useImage(posture) + ' for pose only. Match the stance, body orientation, limb placement and gesture. Fit the intended character’s proportions to the pose and frame the shot to show it clearly.');
  }
  if (preset === 'details' && !extras.some(item => item.image)) throw new Error('Add a labelled detail reference to match.');
  for (const item of extras) {
    if (!item.image) continue;
    const role = roles[item.role];
    if (!role && !item.label.trim()) throw new Error('Describe the custom detail to match.');
    const purpose = [role, item.label.trim()].filter(Boolean).join(' — ');
    instructions.push('Use ' + useImage(item.image) + ' for this detail only: ' + purpose + '.');
  }
  if (images.length > 10) throw new Error('Use up to 10 images total.');
  if (preset === 'custom' && !custom.trim()) throw new Error('Describe the custom edit.');
  if (custom.trim()) instructions.push(custom.trim());
  return {images, prompt: instructions.join('\n')};
}

export function characterSwap(initial, onPresetChange, pickAsset, source) {
  const preset = h('select', {'aria-label': 'Swap preset', onchange: () => { draw(); onPresetChange(); }},
    Object.entries(presets).map(([value, label]) => h('option', {value}, label)));
  preset.value = Object.hasOwn(presets, initial) ? initial : 'character';
  const slots = h('div', {class: 'swap-slots'});
  const element = h('label', {class: 'field'}, h('span', {}, 'Workflow preset'), preset);
  const add = h('button', {class: 'btn ghost small', onclick: () => { details.push({role: 'Accessory', label: ''}); draw(); }}, 'Add reference');
  const count = h('small', {class: 'muted', role: 'status'});
  const references = h('div', {class: 'field'}, slots, h('div', {class: 'row gap'}, add, count));
  let pending = 0;
  let details;
  function primarySlots(mode) {
    return [
      ...(usesCharacter(mode) ? [character] : []),
      ...(usesOutfit(mode) ? [outfit] : []),
      ...(mode === 'compose' ? [pose] : []),
    ];
  }
  function referenceCount() {
    const mode = preset.value;
    return Number(usesSource(mode) && !!source()) +
      [...primarySlots(mode), ...details].filter(item => item.image).length;
  }
  function reservedSlots(mode) {
    return Number(usesSource(mode)) + Number(usesCharacter(mode) && !!character.image) +
      Number(usesOutfit(mode)) + Number(mode === 'compose');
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
        const mode = preset.value;
        if (item === character && !character.image && usesCharacter(mode) && reservedSlots(mode) +
            details.filter(detail => detail.image).length >= 10) {
          throw new Error('Remove a reference before adding a character image.');
        }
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
      item === character ? h('small', {class: 'muted'}, 'Use a character photo, a character LoRA, or both. A photo showing their build helps with body proportions.') : null,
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
    for (const item of primarySlots(mode)) slots.append(slot(item, false));
    for (const item of details) slots.append(slot(item, true));
    count.textContent = referenceCount() + ' of 10 images';
    add.disabled = details.length + reservedSlots(mode) >= 10;
  }
  draw();
  return {
    element, references, refresh: draw, preset: () => preset.value,
    usesSource: () => usesSource(preset.value),
    request(source, loras, custom) {
      if (pending) throw new Error('Wait for the reference image to finish loading.');
      return swapRequest(preset.value, {
        source, identity: character.image, clothing: outfit.image, posture: pose.image,
        extras: details, hasLora: loras.some(l => l.strength !== 0), custom,
      });
    },
  };
}
