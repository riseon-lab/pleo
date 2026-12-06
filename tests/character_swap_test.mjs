// Run against a fresh PLEO_MOCK server. References and adapter are test fixtures.
import assert from 'node:assert/strict';
import {chromium} from 'playwright';

const browser = await chromium.launch(process.env.PLEO_CHROMIUM_PATH
  ? {executablePath: process.env.PLEO_CHROMIUM_PATH} : {});
try {
  const page = await browser.newPage();
  await page.goto(process.env.PLEO_TEST_BASE || 'http://127.0.0.1:3210');
  await page.getByPlaceholder('Password', {exact: true}).fill('pleo-mock-only');
  if (await page.getByPlaceholder('Confirm password').isVisible()) {
    await page.getByPlaceholder('Confirm password').fill('pleo-mock-only');
  }
  await page.locator('#boot button.btn').click();
  await page.locator('[data-path="running"]').click();
  await page.locator('.main-prompt').fill('Original Create draft');
  await page.getByRole('button', {name: 'Character Swap', exact: true}).click();
  const preset = page.getByLabel('Swap preset');
  assert.equal(await preset.inputValue(), 'character');
  const input = page.locator('.main-prompt');
  assert.equal(await input.inputValue(), '');
  const generate = page.getByRole('button', {name: 'Generate edit'});
  async function submit() {
    const response = page.waitForResponse(r => r.url().endsWith('/api/generate'));
    await generate.click();
    const res = await response;
    assert(res.ok(), await res.text());
    return res.request().postDataJSON();
  }
  const images = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 64;
    const ctx = canvas.getContext('2d');
    return Array.from({length: 10}, (_, i) => {
      ctx.fillStyle = 'rgb(' + (i * 20) + ',80,90)';
      ctx.fillRect(0, 0, 64, 64);
      return canvas.toDataURL().split(',')[1];
    });
  });
  async function fillImage(locator, i) {
    await locator.setInputFiles({name: 'photo-' + i + '.png', mimeType: 'image/png', buffer: Buffer.from(images[i], 'base64')});
    await page.locator('.orbit-controls img[src][alt="photo-' + i + '.png"]').first().waitFor();
  }
  await page.getByLabel('Source photo', {exact: true}).setInputFiles({
    name: 'source.png', mimeType: 'image/png', buffer: Buffer.from(images[0], 'base64'),
  });
  await page.getByText('Source photo · source.png', {exact: true}).waitFor();
  await generate.click();
  await page.getByText(/Add a character reference or enable/).waitFor();
  await preset.selectOption('recreate');
  assert.equal((await submit()).ref_image_b64, images[0]);
  await preset.selectOption('character');
  await fillImage(page.getByLabel('Character reference', {exact: true}), 1);
  assert.match((await submit()).prompt, /Keep the complete outfit/);
  await preset.selectOption('outfit');
  await fillImage(page.getByLabel('Outfit reference', {exact: true}), 2);
  const roles = ['Scene / background', 'Pose', 'Lighting', 'Style / colour', 'Second character angle', 'Shoes', 'Accessory'];
  for (const [i, role] of roles.entries()) {
    await page.getByRole('button', {name: 'Add reference', exact: true}).click();
    await page.getByLabel('Reference role', {exact: true}).last().selectOption(role);
    await fillImage(page.getByLabel('Detail reference image').last(), i + 3);
  }
  await page.getByText('10 of 10 images', {exact: true}).waitFor();
  assert(await page.getByRole('button', {name: 'Add reference', exact: true}).isDisabled());
  await input.fill('Keep the left hand visible.');
  const ten = await submit();
  await page.waitForFunction(async expected => {
    const {api} = await import('/js/api.js');
    const {history} = await api('/api/queue');
    return history.some(j => j.prompt === expected && j.asset_id);
  }, ten.prompt);
  assert.deepEqual([ten.ref_image_b64, ...ten.extra_images_b64], images);
  assert.match(ten.prompt, /<image4> for this detail only: the environment and background/);
  assert.match(ten.prompt, /Keep the left hand visible/);
  await page.locator('.swap-slot').first().getByRole('button', {name: 'Remove'}).click();
  await page.getByRole('button', {name: 'Manage LoRAs'}).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', {name: 'Attach character LoRA'}).click();
  const filename = 'swap-' + Date.now() + '.safetensors';
  await (await chooser).setFiles({name: filename, mimeType: 'application/octet-stream', buffer: Buffer.from('test')});
  await page.locator('.lora-stack-name').getByText(filename).waitFor();
  await page.getByRole('button', {name: 'Close', exact: true}).click();
  const lora = await submit();
  assert.equal(lora.loras[0].file, filename);
  assert.match(lora.prompt, /outfit from <image2>/);
  assert.deepEqual(lora.extra_images_b64, images.slice(2));
  await preset.selectOption('details');
  await fillImage(page.getByLabel('Detail reference image'), 4);
  assert.equal((await submit()).extra_images_b64.length, 1);
  await preset.selectOption('custom');
  assert.match((await submit()).prompt, /Keep the left hand visible/);
  await page.locator('[data-path="running"]').click();
  await page.getByRole('heading', {name: 'Create', exact: true}).waitFor();
  assert.equal(await input.inputValue(), 'Original Create draft');
  assert.equal(await preset.count(), 0);
  console.log('PASS separate workspace, presets, ten ordered references, LoRA substitution, and custom instructions');
} finally { await browser.close(); }
