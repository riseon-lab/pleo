// Run against a fresh PLEO_MOCK server.
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';

const browser = await chromium.launch(process.env.PLEO_CHROMIUM_PATH
  ? {executablePath: process.env.PLEO_CHROMIUM_PATH} : {});
try {
  const page = await browser.newPage();
  const requests = [];
  page.on('request', req => {
    if (req.url().endsWith('/api/generate')) requests.push(req.postDataJSON());
  });
  await page.goto(process.env.PLEO_TEST_BASE || 'http://127.0.0.1:3210');
  await page.getByPlaceholder('Password', {exact: true}).fill('pleo-mock-only');
  if (await page.getByPlaceholder('Confirm password').isVisible()) {
    await page.getByPlaceholder('Confirm password').fill('pleo-mock-only');
  }
  await page.locator('#boot button.btn').click();
  await page.locator('[data-path="data-studio"]').click();
  await page.getByText('Generate a character dataset', {exact: true}).click();
  const panel = page.locator('.character-builder');
  const first = panel.locator('.ds-item').first();
  const filename = 'character-' + Date.now() + '.safetensors';
  for (const source of ['LoRA', 'reference', 'both']) {
    const generate = first.getByRole('button', {name: 'Generate shot', exact: true});
    assert(await generate.isDisabled());
    if (source === 'LoRA') {
      const chooser = page.waitForEvent('filechooser');
      await panel.getByRole('button', {name: 'Attach LoRA', exact: true}).click();
      await (await chooser).setFiles({name: filename, mimeType: 'application/octet-stream', buffer: Buffer.from('mock adapter')});
      await panel.getByRole('combobox', {name: 'Character LoRA', exact: true}).locator('option:checked').filter({hasText: filename.replace('.safetensors', '')}).waitFor({state: 'attached'});
    }
    if (source === 'both') await panel.getByRole('combobox', {name: 'Character LoRA', exact: true}).selectOption(filename);
    if (source !== 'LoRA') {
      await panel.getByText('Reference photo or sheet (optional with a LoRA)').click();
      await panel.getByLabel('Upload character reference').setInputFiles(
        fileURLToPath(new URL('../frontend/assets/studio-example.jpg', import.meta.url)));
    }
    await panel.getByText('Generation settings for all shots').click();
    await panel.getByLabel('Steps', {exact: true}).fill('1');
    for (const input of await first.locator('input[type=number]').all()) await input.fill('64');
    await generate.click();
    await first.getByText('Complete', {exact: true}).waitFor({timeout: 120000});
    const request = requests.at(-1);
    assert.equal('ref_image_b64' in request, source !== 'LoRA');
    assert.deepEqual(request.loras.map(l => l.file), source === 'reference' ? [] : [filename]);
    if (source !== 'both') {
      await panel.getByRole('button', {name: 'Start another dataset'}).click();
      await page.getByRole('button', {name: 'Discard and start again'}).click();
    }
  }
  assert.equal(requests.length, 3);
  console.log('PASS attaching a LoRA alone, a reference alone, and a library LoRA with a reference');
} finally {
  await browser.close();
}
