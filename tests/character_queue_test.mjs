// Run with node tests/character_queue_test.mjs
import assert from 'node:assert/strict';
import {characterDirections, characterShots, runSequence} from '../frontend/js/studio/character-shots.js';

const shots = characterShots();
assert.deepEqual(shots.map(s => [s.width, s.height]), [
  ...Array(10).fill([1440, 1440]), ...Array(7).fill([1072, 1920]), ...Array(3).fill([1920, 1072]),
]);
let active = 0, stop = false;
const seen = [];
async function generate(shot, ref) {
  assert.equal(ref, 'original sheet');
  assert.equal(++active, 1);
  seen.push(shot.number);
  await Promise.resolve();
  active--;
  if (shot.number === 2 && seen.length === 2) throw Error('mock failure');
  if (shot.number === 4) stop = true;
  return 'output ' + shot.number;
}
await runSequence(shots, 'original sheet', generate, () => stop, () => {});
assert.deepEqual(seen, [1,2,3,4]);
assert.equal(shots[1].status, 'Failed');
assert.equal(shots[1].selected, undefined);
await runSequence(shots.filter(s => !s.output), 'original sheet', generate, () => false, () => {});
assert.deepEqual(seen.slice(4), [2,...Array.from({length:16}, (_, i) => i+5)]);
assert(shots.every(s => s.selected && s.caption === s.prompt && s.status === 'Complete'));
console.log('PASS preset, sequential generation, stable original, cancellation and selective retry');

const shot = shots[0];
shot.selected = false;
shot.caption = 'Reviewed caption';
await runSequence([shot], 'original sheet', async () => { throw Error('regeneration failed'); }, () => false, () => {});
assert.equal(shot.output, 'output 1');
await runSequence([shot], 'original sheet', async () => 'replacement', () => false, () => {});
assert.equal(shot.output, 'replacement');
assert.equal(shot.selected, false);
assert.equal(shot.caption, 'Reviewed caption');
console.log('PASS regeneration preserves caption and selection, with the prior image retained after failure');

const loraDirections = characterDirections(false, {hair: 'dark brown', eye_colour: 'hazel'});
assert.match(loraDirections, /selected LoRA/);
assert.match(loraDirections, /Hair colour: dark brown/);
assert.match(loraDirections, /Eye colour: hazel/);
assert.doesNotMatch(loraDirections, /reference/);
assert.match(characterDirections(true, {}), /original reference/);
console.log('PASS LoRA-only and reference instructions, with optional appearance traits');
