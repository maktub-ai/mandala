import {expect,test} from '@playwright/test';

for(const language of ['zh-CN','en'] as const) for(const width of [1440,1024,768,390]) {
  test(`empty primary guidance fits ${language} at ${width}px`,async({page},testInfo)=>{
    await page.addInitScript(language=>{localStorage.setItem('mana-language',language);localStorage.setItem('mana-theme',language==='en'?'light':'dark');},language);
    await page.setViewportSize({width,height:850});
    await page.goto('/mandala');
    const guide=page.locator('.mandala-welcome');
    await expect(guide).toBeVisible();
    await expect(guide.getByRole('button')).toHaveCount(4);
    await expect(guide.locator('.mandala-welcome-lead')).toBeVisible();
    await expect(guide.getByRole('button').first()).toBeEnabled();
    for(const button of await guide.getByRole('button').all()) {
      const bounds=await button.boundingBox();
      expect(bounds!.x).toBeGreaterThanOrEqual(0);
      expect(bounds!.x+bounds!.width).toBeLessThanOrEqual(width);
      expect(await button.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
    }
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    await page.screenshot({path:testInfo.outputPath(`welcome-${language}-${width}.png`),fullPage:true,animations:'disabled'});
  });
}

test('Mandala greets first; starters fill or send, the draft survives reload, and the greeting leaves after sending',async({page,request})=>{
  await page.goto('/mandala');
  const guide=page.locator('.mandala-welcome'),composer=page.getByRole('textbox',{name:'消息',exact:true});
  await expect(guide.getByText(/你好，我是 Mandala/)).toBeVisible();
  await expect(guide.getByText(/你已经接入了 Codex/)).toBeVisible();
  await expect(guide.getByRole('button',{name:/帮我组建团队/})).toBeVisible();
  await expect(guide.getByRole('button',{name:'我先说说我的工作',exact:true})).toBeVisible();
  await expect(composer).toHaveAttribute('placeholder',/例如：/);
  const system=await(await request.get('/api/mandala')).json();
  const before=await(await request.get('/api/conversations/'+system.conversation.id+'/history')).json();
  const executions:string[]=[];
  page.on('request',req=>{if(req.method()==='POST'&&/\/api\/conversations\/[^/]+\/(messages|queue)$/.test(new URL(req.url()).pathname))executions.push(req.url());});
  await guide.getByRole('button',{name:'交给你一件事…',exact:true}).focus();
  await page.keyboard.press('Enter');
  await expect(composer).toBeFocused();
  await expect(composer).toHaveValue('帮我');
  await expect(guide.getByRole('button').first()).toBeDisabled();
  await composer.fill('保留我自己编辑的草稿');
  await page.reload();
  await expect(composer).toHaveValue('保留我自己编辑的草稿');
  await expect(guide.getByRole('button').first()).toBeDisabled();
  expect(executions).toEqual([]);
  expect(await(await request.get('/api/conversations/'+system.conversation.id+'/history')).json()).toEqual(before);
  await composer.fill('');
  await guide.getByRole('button',{name:'你能做什么？',exact:true}).click();
  await expect(page.getByText('Fixture reply: 你能做什么？',{exact:true})).toBeVisible();
  expect(executions).toHaveLength(1);
  await expect(guide).toHaveCount(0);
  await expect(composer).toHaveValue('');
  await page.reload();
  await expect(page.getByText('Fixture reply: 你能做什么？',{exact:true})).toBeVisible();
  await expect(guide).toHaveCount(0);
  await page.goto('/?project=&agent=');
  await expect(guide).toHaveCount(0);
});
