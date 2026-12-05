const preset = [
  ['Front close-up', '85 mm front close-up at eye level, relaxed mouth, soft frontal daylight, crewneck tee.'],
  ['Left 45°', '85 mm headshot showing the left cheek at 45 degrees, calm gaze, window light, linen collar.'],
  ['Right 45°', '85 mm headshot showing the right cheek at 45 degrees, thoughtful gaze, bounced daylight, knit sweater.'],
  ['Left profile', '85 mm tight left profile, neutral expression, diffused side light, simple shirt.'],
  ['Right profile', '85 mm tight right profile, relaxed jaw, soft rim light, denim collar.'],
  ['Slightly high angle', '70 mm close-up from just above eye level, attentive gaze, skylight, cotton tee.'],
  ['Slightly low angle', '70 mm close-up from just below eye level, composed expression, soft fill light, casual jacket.'],
  ['Smile', '85 mm eye-level close-up, natural smile, bright open shade, button-down shirt.'],
  ['Serious', '85 mm tight portrait, serious expression, directional studio light, dark turtleneck.'],
  ['Candid laugh', '50 mm candid close-up mid-laugh, soft afternoon light, relaxed sweatshirt.'],
  ['Waist-up front', '50 mm waist-up frontal portrait, neutral expression, softbox lighting, fitted cardigan.'],
  ['Seated', '50 mm seated portrait from knees up, easy smile, window light, casual shirt and trousers.'],
  ['Over shoulder', '70 mm upper-body portrait looking back over one shoulder, curious expression, indirect sunlight, canvas jacket.'],
  ['Full body front', '50 mm full-length front view including feet, relaxed expression and stance, even studio lighting, tee and jeans.'],
  ['Full body side', '50 mm full-length side view including feet, calm expression, diffuse daylight, sweater and trousers.'],
  ['Full body rear', '50 mm full-length rear view including feet, head facing away, relaxed posture, open shade, jacket and jeans.'],
  ['Walking', '35 mm full-length candid mid-stride, slight smile, morning light, casual coat and sneakers.'],
  ['Indoor lifestyle', '35 mm wide environmental portrait in a quiet kitchen, relaxed expression, soft window light, casual layered shirt.'],
  ['Golden hour', '50 mm landscape-framed outdoor portrait, reflective expression, golden-hour backlight, light jacket.'],
  ['Evening', '35 mm wide evening street portrait, calm gaze, warm practical lighting, long coat.'],
];

export function characterDirections(hasReference, {hair, eye_colour}) {
  const identity = hasReference
    ? 'Use the original reference to preserve the exact character identity and proportions. If it is a reference sheet, use its views only to identify the same character.'
    : 'Depict the character from the selected LoRA. Keep the character identity and proportions consistent.';
  return [
    identity,
    hair && `Hair colour: ${hair}`,
    eye_colour && `Eye colour: ${eye_colour}`,
    'Produce one photograph with a single subject, realistic anatomy, no panels, text or watermark.',
  ].filter(Boolean).join('\n');
}

export function characterShots() {
  return preset.map(([title, prompt], i) => ({
    number: i + 1, title, prompt, width: i < 10 ? 1440 : i < 17 ? 1072 : 1920,
    height: i < 10 ? 1440 : i < 17 ? 1920 : 1072, status: 'Ready',
  }));
}

export async function runSequence(shots, original, generate, stopped, update) {
  for (const shot of shots) {
    if (stopped()) break;
    shot.status = 'Submitting';
    update();
    try {
      shot.output = await generate(shot, original);
      shot.status = 'Complete';
      shot.selected ??= true;
      shot.caption ??= shot.prompt.trim();
    } catch (error) {
      shot.status = stopped() ? 'Cancelled' : 'Failed';
      shot.error = error.message;
    }
    await update(shot);
  }
}
