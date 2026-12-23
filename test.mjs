import {createServer} from 'node:http'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdtempSync,writeFileSync,rmSync,copyFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import assert from 'node:assert/strict'
import {fileURLToPath} from 'node:url'
import {setTimeout as wait} from 'node:timers/promises'

const cwd=mkdtempSync(join(tmpdir(),'conductor-'))
const listen=async server=>{
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  return server.address().port
}
let reviews=0
const mock=createServer(async(req,res)=>{
  assert.equal(req.url,'/v1/chat/completions')
  assert.equal(req.headers.authorization,'Bearer test')
  let raw=''
  req.setEncoding('utf8')
  for await(const s of req)raw+=s
  const [system,user]=JSON.parse(raw).messages
  const input=JSON.parse(user.content)
  const rows=[{agent:'worker',task:'调查'}]
  let content='执行结果'
  if(system.content.includes('JSON 数组'))content=JSON.stringify(rows)
  if(input.results){
    assert.equal(input.results[0].result,'执行结果')
    content=JSON.stringify({report:'审核完成',retry:++reviews===1?rows:[]})
  }
  res.end(JSON.stringify({choices:[{message:{content}}]}))
})
const baseURL='http://127.0.0.1:'+await listen(mock)+'/v1'
const free=createServer()
const PORT=await listen(free)
free.close()
const url='http://127.0.0.1:'+PORT
const provider={model:'mock',baseURL,keyEnv:'TEST_KEY'}
writeFileSync(join(cwd,'agents.local.json'),JSON.stringify({leader:provider,worker:provider}))
copyFileSync(new URL('./index.html',import.meta.url),join(cwd,'index.html'))
const child=spawn(process.execPath,[fileURLToPath(new URL('./agent.mjs',import.meta.url))],{cwd,env:{...process.env,PORT,TEST_KEY:'test'},stdio:['ignore','pipe','inherit']})
async function api(body,status=200){
  const res=await fetch(url+'/api',body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{})
  const data=await res.json()
  assert.equal(res.status,status,data.error)
  return data
}
async function until(id,status){
  for(let i=0;i<150;i++){
    const job=(await api()).jobs.find(j=>j.id===id)
    if(job.status===status)return job
    if(job.status==='受阻')throw Error(job.log.join())
    await wait(50)
  }
  throw Error('等待超时 '+status)
}
const leader='演示引擎',goal='策划活动',rows=[{agent:leader,task:'估价'}]
try{
  await once(child.stdout,'data',{signal:AbortSignal.timeout(8000)})
  const html=await (await fetch(url)).text()
  new Function(html.split('<script>')[1].split('</script>')[0])
  await Promise.all([0,1,2,3].map(async mode=>{
    const manual=!!(mode&1),review=!!(mode&2)
    const {id}=await api({goal,leader,manual,review,rows})
    if(review){
      const job=await until(id,'待审批')
      await api({id,action:'note',note:'调整预算'})
      await api({id,action:'approve',rows,version:job.log.length},400)
      await api({id,action:'approve',rows:job.rows,version:job.log.length+1})
      const result=await until(id,'待验收')
      await api({id,action:'accept',version:result.log.length})
    }
    const done=await until(id,'已完成')
    assert.equal(done.rows.length,manual?1:2)
    assert.ok(done.report)
  }))
  const j=await api({goal,leader})
  await api({id:j.id,action:'stop'})
  const real=await api({goal,leader:'leader'})
  assert.equal((await until(real.id,'已完成')).history.length,2)
  await wait(550)
  await until(j.id,'已停止')
  console.log('PASS · 前端脚本、四种模式、反馈、过期审批、停止、模拟模型接口与返工')
}finally{
  if(child.exitCode===null){const done=once(child,'exit');child.kill();await done}
  mock.close()
  rmSync(cwd,{recursive:true,force:true})
}
