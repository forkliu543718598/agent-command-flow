import {createServer} from 'node:http'
import {readFileSync,existsSync,writeFileSync,renameSync,mkdirSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import {resolve} from 'node:path'

const port=Number(process.env.PORT||3230)
const config=existsSync('agents.local.json')?JSON.parse(readFileSync('agents.local.json','utf8').replace(/^\uFEFF/,'')):{}
const agents=Object.keys(config)
const demo='演示引擎'
if(agents.includes(demo))throw Error('演示引擎为保留名称')
const jobs=new Map()
const storage='data/jobs.json'
function requireValue(condition,message){
  if(!condition) throw Error(message)
}
function save(job,status,log){
  job.status=status
  if(log)job.log.push(new Date().toLocaleTimeString('zh-CN')+' '+log)
  mkdirSync('data',{recursive:true})
  writeFileSync(storage+'.tmp',JSON.stringify([...jobs.values()]),{mode:0o600})
  renameSync(storage+'.tmp',storage)
}
function check(rows,allowed){
  requireValue(Array.isArray(rows)&&rows.length>=1&&rows.length<=12,'需要 1 至 12 位执行者')
  return rows.map(({agent,task})=>{
    requireValue(allowed.includes(agent)&&typeof task==='string'&&task.trim()&&task.length<=4000,'请检查执行者名称与职责')
    return {agent,task:task.trim(),state:'等待'}
  })
}
async function ask(agent,phase,input,signal){
  if(agent===demo){
    await new Promise(resolve=>setTimeout(resolve,450))
    if(phase==='plan')return [{agent,task:'提出活动安排'},{agent,task:'核对费用和天气风险'}]
    if(phase==='work')return '演示回复 · '+input.task+'。建议在附近公园野餐，准备室内备选地点。每人预算 50 元。'
    return {report:'演示纪要 · 已回收 '+input.results.length+' 份结果。建议周六在公园野餐，人均预算 50 元，下雨改为室内桌游。',retry:[]}
  }
  const {baseURL,model,keyEnv}=config[agent]
  const url=new URL(baseURL.replace(/\/$/,'')+'/chat/completions')
  requireValue(url.protocol==='https:'||url.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(url.hostname),'请使用 HTTPS 或本机 HTTP')
  const headers={'Content-Type':'application/json'}
  if(keyEnv){
    requireValue(process.env[keyEnv],'未配置环境变量 '+keyEnv)
    headers.Authorization='Bearer '+process.env[keyEnv]
  }
  const instructions={
    plan:'你是决策者。依据目标、历史结果和最新反馈重新分工。从 allowed 中选取 1 至 12 名执行者，允许重复。只输出 JSON 数组 [{"agent":"名称","task":"具体职责与验收要求"}]。',
    work:'你是执行者。只完成 task 指定的分析或撰写，结合目标和反馈回答。说明依据和局限。不要声称执行过外部操作。',
    review:'你是决策者。对照目标审查所有结果，综合作答并说明证据、缺口和分歧。需要返工时提供下一轮任务。只输出 JSON 对象 {"report":"完整中文答复","retry":[{"agent":"allowed中的名字","task":"返工要求"}]}。通过时 retry 为空数组。'
  }
  const response=await fetch(url,{method:'POST',redirect:'error',headers,
    signal:AbortSignal.any([signal,AbortSignal.timeout(120000)]),
    body:JSON.stringify({model,stream:false,messages:[{role:'system',content:instructions[phase]},{role:'user',content:JSON.stringify(input)}]})})
  requireValue(response.ok,agent+' HTTP '+response.status)
  const content=(await response.json()).choices?.[0]?.message?.content?.trim()
  requireValue(content,'模型返回空内容')
  if(phase==='work')return content
  try{return JSON.parse(content.replace(/^\x60{3}(json)?\s*|\s*\x60{3}$/gi,''))}
  catch{throw Error('决策者未返回有效 JSON，请更换模型或重试')}
}
const controllers=new Map()
async function run(job,plan){
  const controller=new AbortController()
  const signal=controller.signal
  controllers.set(job.id,controller)
  const context=()=>({goal:job.goal,feedback:job.feedback,allowed:job.allowed,previous:job.history.at(-1)})
  try{
    if(plan){
      save(job,'规划中','决策者正在拆解任务')
      const rows=await ask(job.leader,'plan',context(),signal)
      signal.throwIfAborted()
      job.rows=check(rows,job.allowed)
      if(job.review)return save(job,'待审批','请核对分工')
    }
    while(!signal.aborted){
      save(job,'执行中','第 '+(job.history.length+1)+' 轮并行派发')
      await Promise.all(job.rows.map(async row=>{
        row.state='执行中'
        try{
          const result=await ask(row.agent,'work',{...context(),task:row.task},signal)
          if(signal.aborted)return
          row.result=result
          row.state='已回传'
        }catch(error){
          if(signal.aborted)return
          row.state='失败'
          row.result=error.message
        }
        save(job,'执行中',row.agent+' '+row.state)
      }))
      signal.throwIfAborted()
      if(job.rows.some(row=>row.state==='失败'))return save(job,'受阻','存在失败节点，请调整后重新派发')
      save(job,'汇总中','决策者复核结果')
      const snapshot=job.feedback.length
      const decision=await ask(job.leader,'review',{...context(),results:job.rows},signal)
      signal.throwIfAborted()
      requireValue(typeof decision.report==='string'&&decision.report.trim()&&Array.isArray(decision.retry),'汇总格式错误')
      job.report=decision.report
      job.history.push({rows:job.rows,report:job.report})
      if(snapshot!==job.feedback.length)return save(job,'待验收','收到新反馈，请复核后重排')
      if(!decision.retry.length)return save(job,job.review?'待验收':'已完成','已汇总结果')
      if(job.history.length>=3)return save(job,'待验收','已达三轮上限，仍有待核验项')
      job.rows=check(decision.retry,job.allowed)
      if(job.review||job.manual)return save(job,'待审批','决策者建议返工，请确认分工')
    }
  }catch(error){
    if(!signal.aborted)save(job,'受阻',error.message)
  }finally{controllers.delete(job.id)}
}
function handle(body){
  if(!body.id){
    const allowed=body.leader===demo?[demo]:agents
    requireValue(allowed.includes(body.leader)&&typeof body.goal==='string'&&body.goal.trim(),'请选择决策者并填写目标')
    const job={id:randomUUID(),goal:body.goal,manual:!!body.manual,review:!!body.review,leader:body.leader,allowed,
      feedback:[],history:[],log:[],rows:body.manual?check(body.rows,allowed):[]}
    jobs.set(job.id,job)
    if(job.manual&&job.review)save(job,'待审批','已收到指定分工')
    else void run(job,!job.manual)
    return job
  }
  const job=jobs.get(body.id)
  requireValue(job&&!['已完成','已停止'].includes(job.status),'任务已结束或不存在')
  if(body.action==='stop'){
    controllers.get(job.id)?.abort()
    job.rows.filter(r=>r.state==='执行中').forEach(r=>r.state='已停止')
    save(job,'已停止','已停止后续调度')
  }else if(body.action==='note'){
    requireValue(typeof body.note==='string'&&body.note.trim(),'请填写反馈')
    job.feedback.push(body.note)
    save(job,job.status,'收到反馈，下一次模型调用生效')
  }else{
    requireValue(!controllers.has(job.id)&&body.version===job.log.length,'状态已更新，请刷新')
    if(body.action==='accept'&&job.status==='待验收')save(job,'已完成','用户已验收')
    else if(body.action==='plan')void run(job,true)
    else if(body.action==='approve'){
      job.rows=check(body.rows,job.allowed)
      void run(job,false)
    }else throw Error('操作无效')
  }
  return job
}
const files={'/':'index.html','/workflow.png':'workflow.png'}
if(resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  if(existsSync(storage))for(const j of JSON.parse(readFileSync(storage,'utf8'))){
    if(['执行中','规划中','汇总中'].includes(j.status))j.status='受阻'
    jobs.set(j.id,j)
  }
  createServer(async(req,res)=>{
    const send=data=>{res.setHeader('Content-Type','application/json');res.end(JSON.stringify(data))}
    const host=req.headers.host
    if(!['localhost:'+port,'127.0.0.1:'+port].includes(host)||req.headers.origin&&req.headers.origin!=='http://'+host||req.headers['sec-fetch-site']==='cross-site'){
      res.writeHead(403).end();return
    }
    try{
      if(Object.hasOwn(files,req.url)){
        res.setHeader('Content-Type',req.url==='/'?'text/html;charset=utf-8':'image/png')
        res.end(readFileSync(files[req.url]));return
      }
      if(req.url!=='/api'){res.writeHead(404).end();return}
      if(req.method==='GET')return send({agents:[demo,...agents],jobs:[...jobs.values()].reverse()})
      requireValue(req.method==='POST'&&req.headers['content-type']==='application/json','仅接受 JSON')
      let raw=''
      req.setEncoding('utf8')
      for await(const chunk of req){raw+=chunk;requireValue(raw.length<100000,'请求过长')}
      send(handle(JSON.parse(raw)))
    }catch(error){res.statusCode=400;send({error:error.message})}
  }).listen(port,'127.0.0.1',()=>console.log('http://127.0.0.1:'+port))
}
