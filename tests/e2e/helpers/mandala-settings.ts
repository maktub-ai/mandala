import {expect, type Page} from '@playwright/test';

export async function setExecutionDetails(page:Page,enabled:boolean) {
  await page.locator('.mandala-header-identity button').click();
  await expect(page).toHaveURL(/\/settings\/mandala$/);
  const toggle=page.getByRole('switch',{name:'显示执行详情',exact:true});
  const previous=await toggle.isChecked();
  if(previous!==enabled){
    await toggle.setChecked(enabled);
    await expect(page.locator('.mandala-settings-page .settings-autosave')).toHaveText('已保存');
  }
  await page.goBack();
  return previous;
}
