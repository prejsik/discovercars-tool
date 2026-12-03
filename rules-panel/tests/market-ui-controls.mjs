export async function openMarketFilters(page) {
 const toggle=page.getByRole('button',{name:/^Filtry rynku:/});
 if(await toggle.isVisible()&&await toggle.getAttribute('aria-expanded')==='false')await toggle.click();
}
import {locationLabel} from '../src/operations.mjs';
/** Picks in the market "Oddział" filter: '*' = all branches, otherwise only that branch (its "tylko" action). */
export async function chooseBranch(page,value) {
 await openMarketFilters(page);
 await page.locator('.branch-filter-button').click();
 const pop=page.locator('.branch-filter-pop');
 await pop.getByRole('button',value==='*'?{name:'Wszystkie',exact:true}:{name:`Tylko ${locationLabel(value)}`,exact:true}).click();
 await pop.waitFor({state:'detached'});
}
/** Text the "Oddział" filter button shows, e.g. "Wszystkie oddziały", "Lotniska (5)" or one branch label. */
export async function branchFilterText(page) {
 return (await page.locator('.branch-filter-button>span').textContent()).trim();
}
