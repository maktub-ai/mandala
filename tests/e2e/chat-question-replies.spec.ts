import { test, expect } from './helpers/execution-fixture';

test('delivers and displays an answer while its Codex turn is still running', async ({ page, request, executionDirectory }, testInfo) => {
  const chat = await (await request.post('/api/conversations', { data: { cwd: executionDirectory, cli: 'codex' } })).json();
  const path = '/api/conversations/' + chat.id;
  const queuedText = 'Follow-up for after the current turn';
  await page.goto('/?conversation=' + chat.id);
  await page.getByRole('textbox', {name:'消息',exact:true}).fill('async-question-running');
  await page.getByRole('button', {name:'发送消息',exact:true}).click();
  const form = page.getByRole('group',{name:'Where should the live preview open?'});
  await expect(form).toBeVisible();
  expect((await (await request.get(path)).json()).conversation.status).toBe('running');
  expect((await request.post(path+'/queue',{data:{text:queuedText,commandKey:crypto.randomUUID()}})).ok()).toBe(true);
  await form.getByRole('radio',{name:'In browser'}).check();
  await page.getByRole('button',{name:'提交回答',exact:true}).click();

  const reply = page.locator('.message.user').filter({has:page.locator('.question-answers')});
  const answer = page.getByText('Live question answered: In browser',{exact:true});
  await expect(reply.locator('dd')).toHaveText('In browser');
  await expect(answer).toBeVisible();
  expect(await reply.evaluate(node=>Boolean(node.compareDocumentPosition(
    [...document.querySelectorAll('.message.text')].find(element=>element.textContent?.includes('Live question answered: In browser'))!,
  ) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
  const pending = page.getByRole('region',{name:'等待发送'});
  await expect(pending).toContainText(queuedText);
  await expect(pending).not.toContainText('In browser');
  const history = await request.get(path+'/history');
  expect(history.ok()).toBe(true);
  expect(await history.text()).not.toContain('<send_user_message_question_reply>');

  for (const [width,theme] of [[1440,'dark'],[390,'light']] as const) {
    await page.evaluate(value=>localStorage.setItem('mana-theme',value),theme);
    await page.setViewportSize({width,height:850});
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme',theme);
    await expect(reply.locator('dd')).toHaveText('In browser');
    await expect(answer).toBeVisible();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    await page.screenshot({path:testInfo.outputPath(theme+'-live-question-reply.png')});
  }
  expect((await request.post(path+'/stop',{data:{}})).ok()).toBe(true);
});

test('shows a saved answer in chat while a newer blocking question is pending', async ({ page, request, executionDirectory }) => {
  const chat = await (await request.post('/api/conversations', {data:{cwd:executionDirectory,cli:'codex'}})).json();
  const path = '/api/conversations/' + chat.id;
  const detail = async () => (await request.get(path)).json();
  expect((await request.post(path+'/messages',{data:{text:'请确认使用的 Codex 界面。'}})).ok()).toBe(true);
  await expect.poll(async()=>[ (await detail()).conversation.status, (await detail()).approvals.length ]).toEqual(['idle',1]);
  expect((await request.post(path+'/messages',{data:{text:'native-question'}})).ok()).toBe(true);
  await expect.poll(async()=>(await detail()).conversation.status).toBe('approval');

  await page.goto('/?conversation=' + chat.id);
  const firstForm = page.locator('form.native-questions').filter({has:page.getByRole('group',{name:'你说的是哪个 Codex 界面？'})});
  await firstForm.getByRole('radio',{name:'Codex 独立桌面 App'}).check();
  await firstForm.getByRole('button',{name:'提交回答',exact:true}).click();
  const reply = page.locator('.message.user .question-answers');
  await expect(reply.locator('dd')).toHaveText('Codex 独立桌面 App');
  await expect(page.getByRole('region',{name:'等待发送'})).toHaveCount(0);
  expect((await detail()).conversation.status).toBe('approval');

  const secondForm = page.locator('form.native-questions').filter({has:page.getByRole('group',{name:'Where should the content open?'})});
  await secondForm.getByRole('radio',{name:'In app Preview inside OpenMana',exact:true}).check();
  await secondForm.getByRole('button',{name:'提交回答',exact:true}).click();
  await expect(page.getByText('明白，我们讨论的是Codex 独立桌面 App。',{exact:true})).toBeVisible();
  await expect(reply.locator('dd')).toHaveText('Codex 独立桌面 App');
});

for (const main of [false, true]) {
  test('submitted choice and ordinary text in ' + (main ? 'Mandala' : 'regular chat'), async ({ page, request, context, executionDirectory }, testInfo) => {
    const chat = main
      ? (await (await request.get('/api/mandala')).json()).conversation
      : await (await request.post('/api/conversations', { data: { cwd: executionDirectory, cli: 'codex' } })).json();
    const errors: string[] = [];
    page.on('pageerror', err => errors.push(err.message));
    page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.goto(main ? '/mandala' : '/?conversation=' + chat.id);
    const prompt = '请确认使用的 Codex 界面。';
    await page.getByRole('textbox', { name: '消息', exact: true }).fill(prompt);
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await page.getByRole('radio', { name: 'Codex 独立桌面 App' }).check();
    await page.getByRole('button', { name: '提交回答' }).click();

    const ordinary = page.locator('.message.user').filter({ hasText: prompt }).first();
    const reply = page.locator('.message.user').filter({ has: page.locator('.question-answers') });
    await expect(reply.locator('dt')).toHaveText('你说的是哪个 Codex 界面？');
    await expect(reply.locator('dd')).toHaveText('Codex 独立桌面 App');
    await expect(page.getByText('明白，我们讨论的是Codex 独立桌面 App。', { exact: true })).toBeVisible();
    await page.reload();
    await expect(ordinary.locator('.message-text')).toHaveText(prompt);
    await expect(ordinary.locator('dl')).toHaveCount(0);
    await expect(reply.locator('dd')).toBeVisible();
    await expect(reply).not.toContainText('questionItemId');
    for (const [width, theme] of [[1440, 'dark'], [390, 'light']] as const) {
      await page.evaluate(value => localStorage.setItem('mana-theme', value), theme);
      await page.setViewportSize({ width, height: 850 });
      await page.reload();
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await reply.scrollIntoViewIfNeeded();
      const box = await reply.boundingBox();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(width);
      await page.screenshot({ path: testInfo.outputPath(theme + '-chat.png') });
      await reply.locator('.message-content').screenshot({ path: testInfo.outputPath(theme + '-reply.png') });
    }
    await reply.hover();
    await reply.getByRole('button', { name: '复制消息', exact: true }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('你说的是哪个 Codex 界面？\nCodex 独立桌面 App');
    expect(errors).toEqual([]);
  });
}
