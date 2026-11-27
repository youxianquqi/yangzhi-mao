import http from 'node:http';
import {readFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';

const host='127.0.0.1';
const port=process.argv.includes('--qa')?41739:41738;
const url='http://'+host+':'+port+'/';
function showUrl(){
 console.log('本地工作台：'+url);
 if(process.platform==='win32'&&process.argv.includes('--open')){
  const browser=spawn('rundll32.exe',['url.dll,FileProtocolHandler',url],{stdio:'ignore',windowsHide:true});
  browser.on('error',()=>console.log('请在浏览器手动打开上述地址。'));
 }
}
const files=new Map([
 ['/',['index.html','text/html;charset=utf-8']],
 ['/index.html',['index.html','text/html;charset=utf-8']],
 ['/app.js',['app.js','text/javascript;charset=utf-8']],
 ['/model.js',['model.js','text/javascript;charset=utf-8']],
 ['/seed.js',['seed.js','text/javascript;charset=utf-8']],
 ['/style.css',['style.css','text/css;charset=utf-8']],
 ['/cat.svg',['cat.svg','image/svg+xml']]
]);
const server=http.createServer(async(req,res)=>{
 const send=(code,message='')=>{res.statusCode=code;res.end(message);};
 res.setHeader('X-Content-Type-Options','nosniff');
 res.setHeader('X-Frame-Options','DENY');
 res.setHeader('Referrer-Policy','no-referrer');
 res.setHeader('Cache-Control','no-store');
 if(req.headers.host!==host+':'+port)return send(403,'Forbidden');
 if(!['GET','HEAD'].includes(req.method))return send(405,'Method not allowed');
 const file=files.get((req.url??'').split('?')[0]);
 if(!file)return send(404,'Not found');
 try{
  const content=await readFile(new URL('./dist/'+file[0],import.meta.url));
  res.setHeader('Content-Type',file[1]);
  send(200,req.method==='HEAD'?'':content);
 }catch{send(503,'File unavailable');}
});
server.on('error',e=>{console.error(e.code==='EADDRINUSE'?port+' 端口已使用；如工作台已运行，直接打开原入口。':e.message);process.exitCode=1;});
server.listen(port,host,showUrl);
