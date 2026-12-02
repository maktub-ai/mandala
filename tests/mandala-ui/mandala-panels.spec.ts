import {expect,test} from '@playwright/test';
let fixture:{mainId:string;goalId:string;chatId:string;eventId:number;agentId:string;projectId:string};
test.beforeAll(async({request})=>{fixture=await(await request.post('/__test__/mandala-panels')).json();});
for(const mode of ['light','dark'])for(const width of [1440,1024,768,390])test(`panels ${mode} ${width}: actual goals, identity, references and focus`,async({page,request},info)=>{
 await page.addInitScript(mode=>localStorage.setItem('mana-theme',mode),mode);await page.setViewportSize({width,height:900});await page.goto('/mandala');
 await expect(page.locator('html')).toHaveAttribute('data-theme',mode);
 if(width<=1100)await page.getByRole('button',{name:'展开右侧栏',exact:true}).click();
 const panel=page.locator('.mandala-panels');await expect(panel.getByText('接通跨项目登录流程，并验证很长的中英文标题 Long operational goal',{exact:true}).last()).toBeVisible();
 await page.evaluate(()=>document.documentElement.style.setProperty('--accent','#7c3aed'));
 const textColor=await page.locator('body').evaluate(element=>getComputedStyle(element).color),mutedColor=await panel.locator('.mandala-collab-heading').first().evaluate(element=>getComputedStyle(element).color);
 await expect(panel.locator('.mandala-collab-task-title').first()).toHaveCSS('color',textColor);await expect(panel.locator('.mandala-collab-task-count').first()).toHaveCSS('color',mutedColor);await expect(panel.locator('.mandala-all-tasks')).toHaveCSS('color',textColor);
 // A Task is a thin parent line; its Chats sit underneath and open in place.
 const toggle=panel.locator('.mandala-collab-task-toggle').last();if(await toggle.getAttribute('aria-expanded')==='false')await toggle.click();
 const chatRow=panel.locator('.mandala-collab-task-chats .mandala-chat-row',{hasText:'登录接口实现'}).last();await expect(chatRow).toContainText('处理中');await expect(chatRow).toContainText('共享测试 Agent');
 await chatRow.getByRole('button',{name:'登录接口实现',exact:true}).click();await expect(chatRow.getByRole('link',{name:'打开对话继续追问',exact:true})).toBeVisible();
 await page.screenshot({path:info.outputPath(`collab-${mode}-${width}.png`),animations:'disabled'});
 await panel.getByRole('tab',{name:'智能体',exact:true}).click();
 await expect(panel.getByText('临时测试 Agent',{exact:true})).toHaveCount(0);
 await expect(panel.locator('.mandala-team-agent-name',{hasText:'共享测试 Agent'}).last()).toBeVisible();
 await expect(panel.getByRole('button',{name:'引用 共享测试 Agent',exact:true}).last()).toBeEnabled();
 await page.screenshot({path:info.outputPath(`teams-${mode}-${width}.png`),animations:'disabled'});
 await panel.getByRole('button',{name:'引用 共享测试 Agent',exact:true}).last().click();
 const composer=page.getByRole('textbox',{name:'消息',exact:true});await expect(composer).toBeFocused();
 await expect(page.locator('.composer-references .composer-reference-tag')).toHaveCount(1);
 if(width<=1100)await page.getByRole('button',{name:'展开右侧栏',exact:true}).click();
 await panel.getByRole('button',{name:'引用 共享测试 Agent',exact:true}).last().click();await expect(page.locator('.composer-references .composer-reference-tag')).toHaveCount(1);
 await composer.fill('保留中文输入');await composer.dispatchEvent('compositionstart');await composer.dispatchEvent('keydown',{key:'Enter',isComposing:true});await expect(composer).toHaveValue('保留中文输入');await composer.dispatchEvent('compositionend');
 if(width<=1100)await page.getByRole('button',{name:'展开右侧栏',exact:true}).click();
 await panel.getByRole('tab',{name:'协作',exact:true}).focus();await page.keyboard.press('ArrowRight');await expect(panel.getByRole('tab',{name:'智能体',exact:true})).toHaveAttribute('aria-selected','true');
 // Schedules live with the Agents that run them; there is no separate tab.
 await expect(panel.getByRole('tab',{name:'定时',exact:true})).toHaveCount(0);
 const schedules=panel.locator('.mandala-team-schedules');await expect(schedules.getByText('每日任务简报',{exact:true})).toBeVisible();await expect(schedules.getByRole('link',{name:/打开全部定时/})).toBeVisible();
 await page.screenshot({path:info.outputPath(`agents-schedules-${mode}-${width}.png`),animations:'disabled'});
 expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
 await page.keyboard.press('Escape');await expect(panel).not.toBeVisible();
 expect((await(await request.get('/api/mandala/goals')).json()).some((goal:{taskId:string})=>goal.taskId===fixture.goalId)).toBe(true);
});

test('selected public slice returns to Mandala without replacing its saved draft',async({page,request})=>{
 await page.goto('/mandala');const composer=page.getByRole('textbox',{name:'消息',exact:true});await composer.fill('保留主聊天草稿');
 await expect.poll(async()=>{const drafts=await(await request.get('/api/drafts')).json();return JSON.stringify(drafts);}).toContain('保留主聊天草稿');
 await page.goto('/?conversation='+fixture.chatId);
 const message=page.locator('.message.text .markdown-text').filter({hasText:'Public opening.'});await expect(message).toBeVisible();
 await message.evaluate(element=>{const node=element.querySelector('p')!.firstChild!;const text=node.textContent!,start=text.indexOf('精确');const range=document.createRange();range.setStart(node,start);range.setEnd(node,start+'精确选择这一句。'.length);const selection=getSelection()!;selection.removeAllRanges();selection.addRange(range);document.dispatchEvent(new Event('selectionchange'));});
 await page.locator('.selection-quote').getByRole('button',{name:'引用到 Mandala',exact:true}).click();
 await expect(page).toHaveURL(/\/mandala\?/);await expect(composer).toHaveValue('保留主聊天草稿');
 await expect(page.locator('.composer-message-excerpt')).toHaveText('精确选择这一句。');
 await expect(page.locator('.composer-references')).not.toContainText('Public opening.');
 await expect.poll(async()=>{const drafts=await(await request.get('/api/drafts')).json();return JSON.stringify(drafts);}).toContain('保留主聊天草稿');await page.reload();await expect(composer).toHaveValue('保留主聊天草稿');await expect(page.locator('.composer-message-excerpt')).toHaveText('精确选择这一句。');
});

test('dragging Project, Agent and Task adds distinct stable references without duplicate or work',async({page,request})=>{
 await page.setViewportSize({width:1440,height:900});await page.goto('/mandala');
 const panel=page.locator('.mandala-panels'),composer=page.getByRole('textbox',{name:'消息',exact:true});
 await expect(panel.locator('.mandala-collab-task')).toHaveCount(1);
 for(const button of await page.locator('.composer-references button').all())await button.click();
 await panel.getByRole('tab',{name:'智能体',exact:true}).click();
 await expect(panel.getByRole('button',{name:'引用 共享测试 Agent',exact:true}).first()).toBeEnabled();
 await panel.locator('.mandala-team').first().dragTo(composer,{sourcePosition:{x:40,y:20}});
 await panel.locator('.mandala-team-agent').first().dragTo(composer);
 await panel.locator('.mandala-team-agent').nth(1).dragTo(composer);
 await expect(page.locator('.composer-reference-tag')).toHaveCount(2);
 await expect(page.locator('.composer-reference-tag').filter({hasText:'Agent'})).toHaveCount(1);
 await panel.getByRole('tab',{name:'协作',exact:true}).click();await panel.locator('.mandala-collab-task-head').dragTo(composer);
 await expect(page.locator('.composer-reference-tag')).toHaveCount(3);
 expect((await(await request.get('/api/mandala/goals')).json())).toHaveLength(1);
});

test('panel loading, empty, error and revoked permission clear data and offer retry',async({page})=>{
 let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
 await page.route('**/api/mandala/goals',async route=>{await gate;await route.fulfill({json:[]});});
 await page.goto('/mandala');const panel=page.locator('.mandala-panels');await expect(panel.getByText('正在读取…',{exact:true})).toBeVisible();release();
 await expect(panel.getByText('在聊天里请智能体帮忙，协作对话和任务会出现在这里。')).toBeVisible();
 await page.unroute('**/api/mandala/goals');await page.route('**/api/mandala/goals',route=>route.fulfill({status:403,json:{error:'Synthetic permission revoked'}}));
 await expect(panel.getByRole('alert')).toContainText('Synthetic permission revoked');await expect(panel.locator('.mandala-collab-task')).toHaveCount(0);
 await page.unroute('**/api/mandala/goals');await panel.getByRole('button',{name:'重试',exact:true}).click();await expect(panel.locator('.mandala-collab-task')).toHaveCount(1);
});

test('Teams keeps missing and null lifecycle unknown while known idle stays non-running',async({page})=>{
 let status:'missing'|'null'|'idle'='null';
 await page.route('**/api/conversation-progress',async route=>{
  const response=await route.fetch(),rows=await response.json();
  await route.fulfill({json:rows.map((row:{id:string;executionStatus?:string|null})=>{
   if(row.id!==fixture.chatId)return row;
   if(status==='missing'){const {executionStatus,...legacy}=row;return legacy;}
   return {...row,executionStatus:status==='null'?null:'idle'};
  })});
 });
 for(const current of ['null','missing','idle'] as const){
  status=current;await page.goto('/mandala');const panel=page.locator('.mandala-panels');
  await panel.getByRole('tab',{name:'智能体',exact:true}).click();
  const shared=panel.locator('.mandala-team-agent').filter({hasText:'共享测试 Agent'}).first();
  if(current==='idle'){await expect(shared).toContainText('空闲');await expect(shared).not.toContainText('执行状态未知');}
  else{await expect(shared).toContainText('1 个对话执行状态未知');await expect(shared).not.toContainText('空闲');await expect(panel.locator('.mandala-panel-summary')).toContainText('1 个对话执行状态未知');}
  await expect(panel.locator('.mandala-team-agent').filter({hasText:'独立测试 Agent'})).toContainText('空闲');
 }
});

test('references a newly linked collaboration chat and its task from the panel', async ({page, request}, info) => {
 const catalog = page.waitForResponse(response =>
  response.ok() && new URL(response.url()).pathname === `/api/conversations/${fixture.mainId}/references`);
 await page.setViewportSize({width:1440,height:900});
 await page.goto('/mandala?conversation='+fixture.mainId);
 await catalog;
 const input = page.getByRole('textbox',{name:'消息',exact:true});
 await input.fill('保留当前协作草稿');
 const title = '新加入的协作对话';
 const created = await request.post('/api/conversations',{
  data:{projectId:fixture.projectId,agentId:fixture.agentId,cli:'codex'},
 });
 expect(created.ok(),await created.text()).toBe(true);
 const {id} = await created.json();
 expect((await request.patch('/api/conversations/'+id,{data:{title}})).ok()).toBe(true);
 const taskPath = '/api/v2/tasks/'+fixture.goalId;
 const {task} = await (await request.get(taskPath)).json();
 const linked = await request.post(taskPath+'/executions',{
  headers:{'Idempotency-Key':crypto.randomUUID()},data:{conversationId:id,expectedRevision:task.revision},
 });
 expect(linked.ok(),await linked.text()).toBe(true);
 const attached = await linked.json();
 const execution = attached.executions.find((item:{conversationId:string})=>item.conversationId===id);
 try {
  const panel = page.locator('.mandala-panels');
  const row = panel.locator('.mandala-collab-task').filter({has:page.locator(`a[href="/tasks/${fixture.goalId}"]`)});
  const toggle = row.locator('.mandala-collab-task-toggle');
  if (await toggle.getAttribute('aria-expanded')==='false') await toggle.click();
  const chat = row.locator(`[data-chat-id="${id}"]`);
  const chatLink = chat.getByRole('button',{name:'引用 '+title,exact:true});
  await expect(chatLink).toBeEnabled({timeout:8000});
  await chatLink.hover({timeout:5000});
  await expect(chatLink).toHaveCSS('opacity','1');
  const card = page.getByRole('group',{name:'对话引用 · '+title,exact:true});
  await chatLink.click();
  await expect(card).toBeVisible();
  await card.getByRole('button',{name:'移除引用 '+title,exact:true}).click();
  await chatLink.dragTo(input);
  await expect(card).toBeVisible();
  await page.screenshot({path:info.outputPath('collaboration-chat-reference.png')});

  const taskTitle = task.goal.split('\n')[0];
  const taskLink = row.getByRole('button',{name:'引用 '+taskTitle,exact:true});
  await taskLink.click();
  const removeTask = page.getByRole('button',{name:'移除引用 '+taskTitle,exact:true});
  await removeTask.click();
  await row.getByRole('link',{name:taskTitle,exact:true}).dragTo(input);
  await expect(removeTask).toBeVisible();
  await taskLink.dragTo(input);
  await expect(removeTask).toHaveCount(1);
  await expect(input).toHaveValue('保留当前协作草稿');
  await expect(page).toHaveURL('/mandala?conversation='+fixture.mainId);
 } finally {
  const current = await (await request.get(taskPath)).json();
  await request.post(taskPath+`/executions/${execution.id}/remove`,{
   headers:{'Idempotency-Key':crypto.randomUUID()},data:{expectedRevision:current.task.revision},
  });
 }
});

test('clicks, drags and selects a follow-up from Collaboration while native capabilities are still loading',async({page,request})=>{
 let resume!:()=>void;
 const waiting=new Promise<void>(resolve=>{resume=resolve;});
 await page.route(url=>url.pathname===`/api/conversations/${fixture.mainId}/references`&&!url.search,async route=>{await waiting;await route.continue();});
 try{
  await page.setViewportSize({width:1440,height:900});
  await page.goto('/mandala?conversation='+fixture.mainId);
  const panel=page.locator('.mandala-panels');
  const {task}=await (await request.get('/api/v2/tasks/'+fixture.goalId)).json();
  const taskName=task.goal.split('\n')[0];
  const row=panel.locator('.mandala-collab-task').filter({has:page.locator(`a[href="/tasks/${fixture.goalId}"]`)});
  const taskLink=row.getByRole('button',{name:'引用 '+taskName,exact:true});
  const composer=page.getByRole('textbox',{name:'消息',exact:true});
  await composer.fill('请核对原记录');
  await row.locator('.mandala-collab-task-head').hover();
  await expect(taskLink).toBeEnabled({timeout:3500});
  await taskLink.click();
  const removeTask=page.getByRole('button',{name:'移除引用 '+taskName,exact:true});
  await expect(removeTask).toBeVisible();
  await removeTask.click();
  const toggle=row.locator('.mandala-collab-task-toggle');
  if(await toggle.getAttribute('aria-expanded')==='false')await toggle.click();
  const chat=row.locator(`[data-chat-id="${fixture.chatId}"]`);
  const {conversation}=await (await request.get('/api/conversations/'+fixture.chatId)).json();
  const chatLink=chat.getByRole('button',{name:'引用 '+conversation.title,exact:true});
  await expect(chatLink).toBeEnabled();
  await chatLink.dragTo(composer);
  const reference=page.getByRole('group',{name:'对话引用 · '+conversation.title,exact:true});
  await expect(reference).toBeVisible();
  await reference.getByRole('combobox',{name:'对话引用方式'}).click();
  await page.getByRole('option',{name:'向此对话提问',exact:true}).click();
  await expect(reference).toContainText('发送后向此对话提问，回复回到这里');
  await taskLink.click();
  await expect(page.getByRole('button',{name:'发送消息',exact:true})).toBeDisabled();
  await expect(removeTask).toBeVisible();
  await removeTask.click();
  await expect(page.getByRole('button',{name:'发送消息',exact:true})).toBeEnabled();
  await expect(composer).toHaveValue('请核对原记录');
 }finally{resume();}
});

test('refreshes task references on first opening the collaboration panel', async ({page,request}) => {
 const {task} = await (await request.get('/api/v2/tasks/'+fixture.goalId)).json();
 const title = task.goal.split('\n')[0];
 // The composer received an earlier snapshot while the collaboration panel was closed.
 await page.route(`**/api/conversations/${fixture.mainId}/references`, async route => {
  const response = await route.fetch();
  const {items} = await response.json();
  await route.fulfill({response,json:{items:items.filter((item:{objectId?:string})=>item.objectId!==fixture.goalId)}});
 }, {times:1});
 const catalog = page.waitForResponse(response =>
  response.ok() && new URL(response.url()).pathname === `/api/conversations/${fixture.mainId}/references`);
 await page.setViewportSize({width:1024,height:900});
 await page.goto('/mandala?conversation='+fixture.mainId);
 await catalog;
 const panel = page.locator('.mandala-panels');
 await expect(panel).not.toBeVisible();
 await page.getByRole('button',{name:'展开右侧栏',exact:true}).click();
 const link = panel.getByRole('button',{name:'引用 '+title,exact:true});
 await expect(link).toBeEnabled();
 await link.click();
 await expect(page.getByRole('button',{name:'移除引用 '+title,exact:true})).toBeVisible();
 await expect(page.getByRole('textbox',{name:'消息',exact:true})).toBeFocused();
});
