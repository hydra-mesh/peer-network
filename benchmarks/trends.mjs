// Summarise complete JSONL from one staged run. Ignore startup before comparisons.
import {readFile} from 'node:fs/promises'
import assert from 'node:assert/strict'

const [file, duration] = process.argv.slice(2)
const records = (await readFile(file,'utf8')).trim().split('\n').map(line=>JSON.parse(line))
assert.ok(records.length >= 16)
const elapsed = records.at(-1).elapsedMs
assert.ok(elapsed >= Number(duration)*60000, 'Stage did not finish')
const percentile = (a,p) => {
  assert.ok(a.length && a.every(Number.isFinite))
  return a.toSorted((x,y)=>x-y)[Math.ceil(p*a.length)-1]
}
assert.equal(percentile([3,5,2,4,1],.95),5)
assert.equal(percentile([4,4],.5),4)
assert.throws(()=>percentile([],.5))
assert.throws(()=>percentile([null],.5))
const groups = new Map()
let files = 0
for (const [i,row] of records.entries()) {
  assert.equal(row.pass,i)
  assert.equal(row.result.length,2)
  if (i===0) continue
  const phase = Math.min(2,Math.floor(3*row.elapsedMs/elapsed))
  for (const r of row.result) {
    assert.equal(r.queuedBytes,0)
    assert.ok(r.rtp.received>2)
    if (r.fileMs!==null) files++
    const key = r.profile+'-'+phase
    if (!groups.has(key)) groups.set(key,[])
    groups.get(key).push(r)
  }
}
const summary = []
for (const [key,rows] of [...groups].sort()) {
  const median = fn => Math.round(percentile(rows.map(fn),.5)*10)/10
  summary.push({key,n:rows.length,rpcP95:median(r=>r.rpcMs[1]),gapP95:median(r=>r.frameGapMs[1]),
    postGcKiB:median(r=>r.afterClose.JSHeapUsedSize/1024),
    listeners:median(r=>r.afterClose.JSEventListeners),
    rssMiB:rows.every(r=>r.closedSystem.rssKiB!=null)?median(r=>r.closedSystem.rssKiB/1024):null,
    fileMs:rows[0].fileMs===null?null:median(r=>r.fileMs)})
}
assert.equal(summary.length,9,'Missing profile in a time window')
const passes = records.length-1
console.log(JSON.stringify({elapsed,passes,files,requests:passes*72,frames:passes*96,summary},null,2))
