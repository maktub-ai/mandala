import {expect,test} from '@playwright/test';

const catalog=Array.from({length:12},(_,index)=>({id:`model-${index}`,label:`Model ${index}`,provider:index<6?'Alpha':'Beta',
  description:index===3?'Fast and light':undefined,isDefault:index===0,supportedReasoningEfforts:index===3?['low','medium','high']:index===5?[]:['low','high']}));

test('the main chat edits Mandala’s model and effort from one panel that stays usable with many models',async({page,request},testInfo)=>{
  await page.route('**/api/models?*',route=>route.fulfill({json:catalog}));
  await page.setViewportSize({width:1280,height:850});
  await page.goto('/mandala');
  const pill=page.getByRole('button',{name:'模型和思考强度',exact:true});
  await expect(pill).toContainText('Model 0');
  await pill.click();
  const panel=page.getByRole('group',{name:'模型和思考强度',exact:true});
  await expect(panel).toContainText('改的是 Mandala 的设置');
  await expect(panel.getByText('Alpha',{exact:true})).toBeVisible();
  await panel.getByRole('searchbox',{name:'搜索模型'}).fill('fast');
  const models=panel.getByRole('radiogroup',{name:'模型',exact:true});
  await expect(models.getByRole('radio')).toHaveCount(1);
  await page.screenshot({path:testInfo.outputPath('run-config-search.png')});
  await models.getByRole('radio',{name:/Model 3/}).click();
  const efforts=panel.getByRole('radiogroup',{name:'思考强度',exact:true});
  await expect(efforts.getByRole('radio')).toHaveCount(3);
  await efforts.getByRole('radio',{name:'高',exact:true}).click();
  await expect(efforts.getByRole('radio',{name:'高',exact:true})).toHaveAttribute('aria-checked','true');
  await expect(pill).toContainText('Model 3');
  const saved=(await(await request.get('/api/config')).json()).config;
  const mandala=saved.agents.find((agent:any)=>agent.id===saved.mandala.agentId);
  expect(mandala.models[mandala.defaultCli]).toBe('model-3');
  expect(mandala.defaultEffort).toMatchObject({model:'model-3',effort:'high'});
  await panel.getByRole('searchbox',{name:'搜索模型'}).fill('Model 5');
  await models.getByRole('radio',{name:/Model 5/}).click();
  await expect(panel).toContainText('这个模型没有可调的思考强度');
  await page.screenshot({path:testInfo.outputPath('run-config-no-effort.png')});
  await page.setViewportSize({width:390,height:800});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await page.screenshot({path:testInfo.outputPath('run-config-narrow.png')});
});
