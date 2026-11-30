import {expect,test} from '@playwright/test';
test.beforeAll(async({request})=>{await request.post('/__test__/mandala-panels');});
// The status label is the only status control on a collaboration row; it opens a short menu of allowed states.
for(const mode of ['light','dark'])test(`collab status menu ${mode}: label opens choices and the row context menu opens the same menu`,async({page},info)=>{
 await page.addInitScript(mode=>localStorage.setItem('mana-theme',mode),mode);await page.setViewportSize({width:1440,height:900});await page.goto('/mandala');
 const panel=page.locator('.mandala-panels'),task=panel.locator('.mandala-collab-task').first();
 const trigger=task.locator('.collab-status-trigger');await expect(trigger).toBeVisible();
 await expect(trigger).toHaveAttribute('aria-label',/^修改任务状态：/);
 await trigger.click();
 const menu=page.locator('.collab-status-menu');await expect(menu).toBeVisible();await expect(menu).toContainText('改为');
 await expect(menu.getByRole('menuitem',{name:/取消任务/})).toBeVisible();
 await page.screenshot({path:info.outputPath(`collab-status-menu-${mode}.png`),animations:'disabled'});
 await page.keyboard.press('Escape');await expect(menu).toBeHidden();
 await task.locator('.mandala-collab-task-head').click({button:'right'});await expect(menu).toBeVisible();
 await page.keyboard.press('Escape');
 // A blocked reason reads as ordinary text; only the status mark carries colour.
 const blocked=panel.locator('.mandala-collab-task-blocked');
 if(await blocked.count()){const text=await page.locator('body').evaluate(element=>getComputedStyle(element).color);await expect(blocked.first()).toHaveCSS('color',text);}
});
