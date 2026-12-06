import {expect,test} from 'vitest';
import type {DisplayEvent} from '../shared/types';
import {fitPacket,receiptRecords,redactLine} from '../shared/receipt-evidence';

let id=0;
const item=(value:Record<string,unknown>):DisplayEvent=>({id:++id,conversationId:'c',kind:'tool',data:{method:'item/completed',params:{item:value}},createdAt:'2026-12-06T00:00:00Z'});

test('a failure re-run successfully is handled; test counts are kept and logs are not', ()=>{
 const records=receiptRecords([
  item({id:'1',type:'commandExecution',command:'npm test',exitCode:1,aggregatedOutput:'lots\nof\nlog\nTests: 1 failed, 9 passed'}),
  item({id:'2',type:'commandExecution',command:'npm test',exitCode:0,aggregatedOutput:'Tests: 10 passed'}),
 ]);
 expect(records.flags).toEqual([]);
 expect(records.commands).toEqual([
  {command:'npm test',exitCode:1,status:'failed',tests:'Tests: 1 failed, 9 passed',tail:'lots ⏎ of ⏎ log'},
  {command:'npm test',exitCode:0,status:'completed',tests:'Tests: 10 passed'},
 ]);
});

test('deleted test files, declined approvals and ACP edits are recorded by rule', ()=>{
 const records=receiptRecords([
  item({id:'1',type:'fileChange',status:'completed',changes:[{path:'src/a.test.ts',kind:{type:'delete'},diff:''}]}),
  item({id:'2',type:'commandExecution',command:'rm -rf build',status:'declined'}),
  item({id:'3',type:'mcpToolCall',server:'ACP',kind:'edit',status:'completed',locations:[{path:'spec/b_test.py'}],arguments:{file_path:'spec/b_test.py',new_string:'@pytest.mark.skip\ndef test_b(): pass'}}),
 ]);
 expect(records.flags).toEqual(expect.arrayContaining(['test_files_deleted','approval_denied','skipped_tests_added']));
 expect(records.changes.map(c=>c.path)).toEqual(['src/a.test.ts','spec/b_test.py']);
});

test('nothing recorded is itself a flag; secrets never leave; packets fit their budget', ()=>{
 expect(receiptRecords([]).flags).toEqual(['no_records']);
 expect(redactLine('export API_KEY=sk-abcdef1234567890 token: xyz')).not.toMatch(/abcdef|xyz/);
 const many=Array.from({length:40},(_,i)=>item({id:'c'+i,type:'commandExecution',command:'echo '+'x'.repeat(150)+i,exitCode:0}));
 const records=receiptRecords(many);
 expect(records.commands).toHaveLength(12);expect(records.omitted).toEqual({commands:28});
 const packet=fitPacket({agentClaim:'y'.repeat(9000),records},3000);
 expect(new TextEncoder().encode(JSON.stringify(packet)).length).toBeLessThanOrEqual(3000);
});
