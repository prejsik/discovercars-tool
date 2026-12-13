import assert from 'node:assert/strict';
import test from 'node:test';
import {branchRanking,groupReserves,topShare} from '../src/dashboard-model.mjs';

test('branch ranking separates missing offers, unknown readings and comparable prices, including ties',()=>{
  const row={location:'A',marketConfirmed:true,competitor:100};
  const branches=branchRanking([
    {...row,location:'B',mm:120,gap:-20},
    {...row,mm:null,gap:null},
    {...row,mm:null,gap:null,marketConfirmed:false},
    {...row,mm:100,gap:0},
    {...row,mm:70,gap:30,rank:1},
    {...row,mm:110,gap:-10},
    {...row,mm:120,gap:-20},
    {...row,mm:90,gap:null,competitor:null,rank:1},
  ]);
  assert.deepEqual(branches,[
    {location:'A',missing:1,over:1,reserve:1,unavailable:1,top:2,comparable:4},
    {location:'B',missing:0,over:1,reserve:0,unavailable:0,top:0,comparable:1},
  ]);
});

test('Top1 shows an unknown share without price pairs and reserves 100% for every pair',()=>{
  assert.equal(topShare(0,0),'—');
  assert.equal(topShare(0,5),'0%');
  assert.equal(topShare(2,3),'67%');
  assert.equal(topShare(299,300),'99%');
  assert.equal(topShare(300,300),'100%');
});

test('only consecutive rental lengths with identical offers form a group without losing any details',()=>{
  const row={location:'A',date:'2026-11-04',transmission:'automatic',provider:'X',mm:50,competitor:80};
  const rows=[2,3,4,6].map(duration=>({...row,duration}));
  const groups=groupReserves(rows);
  assert.deepEqual(groups.map(items=>items.length),[3,1]);
  assert.deepEqual(groups.flat(),rows);
  for (const change of [{provider:'Y'},{provider:null},{location:'B'},{date:'2026-11-05'},
    {transmission:'all'},{mm:51},{competitor:81},{duration:2}]) {
    assert.equal(groupReserves([rows[0],{...rows[1],...change}]).length,2);
  }
  assert.equal(groupReserves(rows.slice(0,2).map(item=>({...item,provider:null}))).length,2);
});
