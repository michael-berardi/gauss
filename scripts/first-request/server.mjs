// Stands in for a model: writes down every request, answers "ok". AGENT=<name> node scripts/first-request/server.mjs <folder> [port]
import fs from "node:fs";
import http from "node:http";
const dir = process.argv[2];
if (!dir) throw new Error("usage: AGENT=<name> node server.mjs <folder> [port]");
fs.mkdirSync(dir, { recursive: true });
let n=0;
http.createServer((q,s)=>{let b="";q.on("data",c=>b+=c);q.on("end",()=>{
 if(q.method==="GET"){s.setHeader("content-type","application/json");return s.end(JSON.stringify({object:"list",data:[{id:"claude-sonnet-5-6",object:"model",type:"model",display_name:"s"}]}))}
 const u=q.url; fs.writeFileSync(`${dir}/${process.env.AGENT || "agent"}-${String(++n).padStart(3,"0")}.json`,JSON.stringify({url:u,body:b}));
 let j={};try{j=JSON.parse(b)}catch{}
 const sse=(e)=>{s.setHeader("content-type","text/event-stream");for(const [k,d] of e)s.write((k?`event: ${k}\n`:"")+`data: ${typeof d==="string"?d:JSON.stringify(d)}\n\n`);s.end()};
 if(u.includes("count_tokens")){s.setHeader("content-type","application/json");return s.end('{"input_tokens":10}')}
 if(u.includes("/messages")){const m={id:"msg_1",type:"message",role:"assistant",model:j.model,content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:10,output_tokens:1}};
  if(!j.stream){s.setHeader("content-type","application/json");return s.end(JSON.stringify({...m,content:[{type:"text",text:"ok"}],stop_reason:"end_turn"}))}
  return sse([["message_start",{type:"message_start",message:m}],["content_block_start",{type:"content_block_start",index:0,content_block:{type:"text",text:""}}],["content_block_delta",{type:"content_block_delta",index:0,delta:{type:"text_delta",text:"ok"}}],["content_block_stop",{type:"content_block_stop",index:0}],["message_delta",{type:"message_delta",delta:{stop_reason:"end_turn",stop_sequence:null},usage:{output_tokens:1}}],["message_stop",{type:"message_stop"}]])}
 if(u.includes("/responses")){const r={id:"r1",object:"response",model:j.model,output:[{type:"message",id:"m1",role:"assistant",status:"completed",content:[{type:"output_text",text:"ok",annotations:[]}]}],status:"completed",usage:{input_tokens:10,output_tokens:1,total_tokens:11,input_tokens_details:{cached_tokens:0},output_tokens_details:{reasoning_tokens:0}}};
  return sse([["response.created",{type:"response.created",response:{...r,output:[],status:"in_progress"}}],["response.output_item.done",{type:"response.output_item.done",output_index:0,item:r.output[0]}],["response.completed",{type:"response.completed",response:r}]])}
 const c={id:"c1",object:"chat.completion",model:j.model,created:1};
 if(!j.stream){s.setHeader("content-type","application/json");return s.end(JSON.stringify({...c,choices:[{index:0,message:{role:"assistant",content:"ok"},finish_reason:"stop"}],usage:{prompt_tokens:10,completion_tokens:1,total_tokens:11}}))}
 sse([["",{...c,object:"chat.completion.chunk",choices:[{index:0,delta:{role:"assistant",content:"ok"},finish_reason:null}]}],["",{...c,object:"chat.completion.chunk",choices:[{index:0,delta:{},finish_reason:"stop"}],usage:{prompt_tokens:10,completion_tokens:1,total_tokens:11}}],["","[DONE]"]])
})}).listen(Number(process.argv[3]) || 8911, "127.0.0.1");
