import {expect,test} from '@playwright/test';

const fixturePath='/__test__/collaboration-handoff';

for(const mode of ['light','dark'] as const)for(const width of [1440,390]){
 test(`the original turn updates once as work is withdrawn and transferred, ${mode} ${width}`,async({page,request},info)=>{
  const fixture=await (await request.post(fixturePath)).json();
  await page.addInitScript(value=>localStorage.setItem('mana-theme',value),mode);
  await page.setViewportSize({width,height:width===390?844:900});
  await page.goto('/mandala');
  const turn=page.locator('.chat-turn').filter({has:page.locator(`[data-message-key="${fixture.sourceEventId}"]`)});
  const receipt=turn.getByRole('region',{name:'分工变更',exact:true});
  const old=receipt.getByRole('listitem').filter({hasText:'数据分析'});
  const next=receipt.getByRole('listitem').filter({hasText:'支付网关'});
  const update=async(phase:string)=>expect((await request.post(fixturePath,{data:{...fixture,phase}})).ok()).toBe(true);

  await expect(page.locator('html')).toHaveAttribute('data-theme',mode);
  await expect(old).toContainText('正在撤回');
  await expect(next).toContainText('等待原委派结束');
  await expect(next.getByRole('link')).toHaveCount(0);
  await expect(old.getByRole('link')).toHaveAttribute('href','/?conversation='+fixture.oldChatId);
  await update('assigning');
  await expect(old).toContainText('已撤回');
  await expect(next).toContainText('正在移交');
  await expect(next).not.toContainText('已转交');

  await update('transferred');
  await update('transferred');
  const verifyTransfer=async()=>{
   await expect(receipt).toHaveCount(1);
   await expect(old).toContainText('已撤回');
   await expect(next).toContainText('已转交');
   await expect(next.getByRole('link')).toHaveAttribute('href','/?conversation='+fixture.newChatId);
   await expect(receipt.getByRole('button')).toHaveCount(0);
  };
  await verifyTransfer();
  await page.reload();
  await verifyTransfer();
  const box=await receipt.boundingBox();
  expect(box!.x).toBeGreaterThanOrEqual(0);expect(box!.x+box!.width).toBeLessThanOrEqual(width);
  await receipt.scrollIntoViewIfNeeded();
  await page.screenshot({path:info.outputPath('transfer.png'),animations:'disabled'});
  await receipt.screenshot({path:info.outputPath('receipt.png'),animations:'disabled'});
  await next.getByRole('link').focus();await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp('conversation='+fixture.newChatId));
  await page.goBack();await old.getByRole('link').click();
  await expect(page).toHaveURL(new RegExp('conversation='+fixture.oldChatId));
 });
}

test('withdrawal and failed transfer preserve the last confirmed status and protect links',async({page,request})=>{
 const fixture=await (await request.post(fixturePath,{data:{action:'withdraw',phase:'withdrawn'}})).json();
 const failed=await (await request.post(fixturePath,{data:{phase:'failed',previousWithdrawn:true,errorCode:'specialist_unavailable'}})).json();
 const unknown=await (await request.post(fixturePath,{data:{phase:'failed',oldChatId:'unavailable-chat',errorCode:'PRIVATE_DIAGNOSTIC'}})).json();
 await page.goto('/mandala');
 const receipt=(id:number)=>page.locator('.chat-turn').filter({has:page.locator(`[data-message-key="${id}"]`)}).getByRole('region',{name:'分工变更'});
 // Each fixture also writes an unrelated user turn. Load the earliest one across the history boundary.
 const earlier=page.getByRole('button',{name:'加载更早的记录',exact:true});
 await expect(earlier).toBeVisible();await earlier.click();
 const withdrawn=receipt(fixture.sourceEventId),stopped=receipt(failed.sourceEventId),uncertain=receipt(unknown.sourceEventId);
 await expect(withdrawn.getByRole('listitem')).toHaveCount(1);
 await expect(withdrawn).toContainText('已撤回');
 await expect(stopped).toContainText('已撤回');
 await expect(stopped).toContainText('接收智能体暂时不可用');
 await expect(stopped).not.toContainText('已转交');
 await expect(uncertain).toContainText('撤回待确认');
 await expect(uncertain).not.toContainText('PRIVATE_DIAGNOSTIC');
 await expect(uncertain.getByRole('link')).toHaveCount(0);
});

test('a previous Agent who finished the assignment retains that outcome',async({page,request})=>{
 const completed=await (await request.post(fixturePath,{data:{phase:'transferred',previousCompleted:true}})).json();
 const withdrawn=await (await request.post(fixturePath,{data:{action:'withdraw',phase:'withdrawn',previousCompleted:true}})).json();
 await page.goto('/mandala');
 for(const fixture of [completed,withdrawn]){
  const turn=page.locator('.chat-turn').filter({has:page.locator(`[data-message-key="${fixture.sourceEventId}"]`)});
  const previous=turn.getByRole('region',{name:'分工变更'}).getByRole('listitem').filter({hasText:'数据分析'});
  await expect(previous).toContainText('已完成');
  await expect(previous).not.toContainText('已撤回');
 }
});

test('the original inquiry and the handoff tell the same story without repeating the new dispatch',async({page,request})=>{
 const f=await(await request.post(fixturePath,{data:{phase:'transferred',includeInquiries:true,previousWithdrawn:true}})).json();
 await page.goto('/mandala');
 const turn=(id:number)=>page.locator('.chat-turn').filter({has:page.locator(`[data-message-key="${id}"]`)});
 const original=turn(f.originEventId).getByRole('region',{name:'消息委派与回报'});
 await expect(original).toContainText('已撤回');await expect(original).not.toContainText('执行未完成');
 await expect(turn(f.sourceEventId).getByRole('region',{name:'分工变更'})).toContainText('已转交');
 await expect(turn(f.sourceEventId).getByRole('region',{name:'消息委派与回报'})).toHaveCount(0);
});

test('a follow-up links to the original chat and only confirms delivery after the receiver starts',async({page,request},info)=>{
 const path='/__test__/existing-chat-follow-up',f=await(await request.post(path)).json();
 await page.setViewportSize({width:390,height:844});
 await page.goto('/mandala');
 const turn=page.locator('.chat-turn').filter({has:page.locator(`[data-message-key="${f.sourceEventId}"]`)});
 const card=turn.getByRole('region',{name:'跟进已有对话'});
 await expect(card).toContainText('iOS 退款复现');await expect(card).toContainText('客户端工程');
 await expect(card).toContainText('排队中');await expect(card).not.toContainText('已送达');
 expect((await request.post(path,{data:{...f,state:'running'}})).ok()).toBe(true);
 await expect(card).toContainText('已送达');await expect(card.getByRole('link')).toHaveCount(1);
 await page.reload();await expect(card).toContainText('已送达');
 await card.screenshot({path:info.outputPath('follow-up.png'),animations:'disabled'});
 await card.getByRole('link').click();await expect(page).toHaveURL(new RegExp('conversation='+f.conversationId));
 await expect(page.getByText('昨日记录：订单详情页偶尔会发出两次退款请求。',{exact:true})).toBeVisible();
 await expect(page.getByRole('region',{name:'消息委派与回报'})).toContainText('iOS 6.4');
});
