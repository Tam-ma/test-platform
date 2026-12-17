import test from 'node:test'
import assert from 'node:assert/strict'
import { privateRecord, desktopRecord } from './private-record.mjs'

test('scrubs evidence using identifiers from fields omitted by the importer', () => {
  const src = { ranking: { accounts: ['bench-person'] }, orchestrator: { account: 'bench-orch' } }
  const fields = { failures: [{ reason: 'bench-orch bench-person /Users/example/a sk-fixturesecret123' }],
    verdicts: { judge: { account_folder:'/private/example' } }, score:2 }
  assert.deepEqual(privateRecord(src,fields),{ failures:[{reason:'[account] [account] [path] [redacted]'}],
    verdicts:{judge:{}}, score:2 })
})

test('maps UI harness, model and person participation separately', () => {
  const source = {driver:'ui', orchestrator:{model:'model-a'}, needed_person:{total:2},
    asked_before_building:true,
    ambiguity:{asked_before_building:true, checked_by_pass:false, extra_secret:'drop-me',
      checks:[{id:'ambiguity:rounding', ok:false, detail:'mismatch in /Users/example/work', secret:'drop'}]},
    person_exchanges:[{action:'answer',kind:'clarification',before_building:true,text:'private'}],
    ai:{by_role:[{role:'architect',turns:4,account:'private',extra:'private'}]}}
  const run = desktopRecord(source)
  assert.equal(run.driver,'ui')
  assert.deepEqual(run.orchestrator,{provider:'tamma-desktop',model:'model-a'})
  assert.equal(run.asked_before_building,true)
  assert.deepEqual(run.ambiguity,{asked_before_building:true, checked_by_pass:false,
    checks:[{id:'ambiguity:rounding', ok:false, detail:'mismatch in /Users/example/work'}]})
  assert.deepEqual(privateRecord(source, run).ambiguity,{asked_before_building:true, checked_by_pass:false,
    checks:[{id:'ambiguity:rounding', ok:false, detail:'mismatch in [path]'}]})
  assert.deepEqual(run.person_exchanges,[{action:'answer',kind:'clarification',before_building:true}])
  assert.equal(run.needed_person.total,2)
  assert.deepEqual(run.ai.by_role,[{role:'architect',turns:4}])
})
