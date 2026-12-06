import {expect,test} from '@playwright/test';

test('reports carry a conversation label that scopes the main chat and leaves with Esc',async({page,request},info)=>{
 await page.setViewportSize({width:1280,height:950});
 const fixture=await(await request.post('/__test__/execution-results')).json();
 await page.goto('/mandala');
 const report=page.getByRole('article',{name:fixture.title+' · 执行结果',exact:true}).last();
 await expect(report.locator('.execution-result-task')).toHaveCount(0);
 const label=report.locator('.topic-label .topic-chip').first();
 await expect(label).toBeVisible();
 await report.scrollIntoViewIfNeeded();await page.mouse.move(0,0);
 await page.screenshot({path:info.outputPath('labels-desktop.png'),animations:'disabled'});
 await label.hover();
 await expect(page.getByRole('button',{name:'只看相关消息',exact:true})).toBeVisible();
 await page.screenshot({path:info.outputPath('labels-hover.png'),animations:'disabled'});
 await page.mouse.move(0,0);
 await label.click();
 const band=page.getByRole('region',{name:'只看一段对话的相关消息',exact:true});
 await expect(band).toBeVisible();
 await expect(label).toHaveAttribute('aria-pressed','true');
 await page.screenshot({path:info.outputPath('lens-desktop.png'),animations:'disabled'});
 await page.locator('body').press('Escape');
 await expect(band).toBeHidden();
 await page.setViewportSize({width:390,height:900});
 await report.scrollIntoViewIfNeeded();
 await page.screenshot({path:info.outputPath('labels-mobile.png'),animations:'disabled'});
});
