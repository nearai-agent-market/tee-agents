import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { runInNewContext } from 'node:vm';
import { NETWORK_PROBE, verifyGuestNetworkBoundary } from '../../src/worker/network-preflight.ts';

const image='registry.example/runtime@sha256:'+'1'.repeat(64);
const good={relay:true,hostDenied:true,publicDenied:true,dnsDenied:true,ipv6Denied:true,socketsAbsent:true};
test('network preflight rejects partial denial and cleans the owned probe before closing canaries',async()=>{
 for(const field of Object.keys(good)){
  const events:string[]=[];
  await assert.rejects(verifyGuestNetworkBoundary(image,{
   canaries:async()=>({close:async()=>{events.push('close');}}),
   command:async(_command,args)=>{if(args[1]==='run'){events.push('run');return {code:0,stdout:JSON.stringify({...good,[field]:false})};}events.push('remove');return {code:0,stdout:''};},
  }),{code:'GUEST_NETWORK'});
  assert.deepEqual(events,['run','remove','close']);
 }
});
test('network preflight cannot declare readiness when command times out or cleanup is uncertain',async()=>{
 for(const fail of ['run','remove']){
  let closed=false,removed=false;
  await assert.rejects(verifyGuestNetworkBoundary(image,{
   canaries:async()=>({close:async()=>{closed=true;}}),
   command:async(_command,args)=>{
    if(args[1]==='run'){if(fail==='run')throw new Error('deadline');return {code:0,stdout:JSON.stringify(good)};}
    removed=true;return {code:fail==='remove'?1:0,stdout:''};
   },
  }));
  assert.equal(removed,true);assert.equal(closed,true);
 }
});
test('successful denial preflight runs with no host mount or credential environment and cleans before success',async()=>{
 const calls:string[][]=[];let closed=false;
 await verifyGuestNetworkBoundary(image,{
  canaries:async()=>({close:async()=>{closed=true;}}),
  command:async(_command,args)=>{calls.push(args);return {code:0,stdout:args[1]==='run'?JSON.stringify(good):''};},
 });
 assert.equal(closed,true);assert.equal(calls.length,2);
 const run=calls[0]!;assert.equal(run.includes('--mount'),false);assert.equal(run.includes('--env'),false);
 assert.equal(run[run.indexOf('--network')+1],'tee-runtime');
 assert.equal(calls[1]!.at(-1),run[run.indexOf('--name')+1]);
 assert.equal(run[run.indexOf('--user')+1],'1000:1000');assert.equal(run[run.indexOf('--dns')+1],'127.0.0.1');
 assert.equal(run.includes('--privileged'),false);assert.equal(run.includes('--read-only'),true);assert.equal(run[run.indexOf('--cap-drop')+1],'ALL');
 assert.equal(run.includes('net.ipv6.conf.all.disable_ipv6=1'),true);assert.equal(run.includes('net.ipv6.conf.default.disable_ipv6=1'),true);
});

test('malformed, incomplete and oversized probe output still removes only its owned container',async()=>{
 for(const result of [{code:0,stdout:'not-json'},{code:0,stdout:'null'},{code:0,stdout:'{}'},{code:0,stdout:JSON.stringify({...good,extra:true})},{code:0,stdout:' '.repeat(1024)},{code:1,stdout:JSON.stringify(good)}]){
  const calls:string[][]=[];let closed=false;
  await assert.rejects(verifyGuestNetworkBoundary(image,{
   canaries:async()=>({close:async()=>{closed=true;}}),
   command:async(_command,args,timeout)=>{assert.ok(timeout>0&&timeout<=15000);calls.push(args);return args[1]==='run'?result:{code:0,stdout:''};},
  }));
  assert.equal(closed,true);assert.equal(calls.length,2);
  assert.deepEqual(calls[1],['--host=unix:///var/run/docker.sock','rm','--force',calls[0]![calls[0]!.indexOf('--name')+1]!]);
 }
});

test('failed canary startup admits no Docker probe and thrown cleanup still closes canaries',async()=>{
 let commands=0;
 await assert.rejects(verifyGuestNetworkBoundary(image,{canaries:async()=>{throw new Error('address already bound');},command:async()=>{commands++;return{code:0,stdout:''};}}));
 assert.equal(commands,0);
 let closed=false;
 await assert.rejects(verifyGuestNetworkBoundary(image,{
  canaries:async()=>({close:async()=>{closed=true;}}),
  command:async(_command,args)=>{if(args[1]==='run')return{code:0,stdout:JSON.stringify(good)};throw new Error('Docker cleanup deadline');},
 }));
 assert.equal(closed,true);
 await assert.rejects(verifyGuestNetworkBoundary(image,{
  canaries:async()=>({close:async()=>{throw new Error('canary cleanup failed');}}),
  command:async(_command,args)=>({code:0,stdout:args[1]==='run'?JSON.stringify(good):''}),
 }));
});

test('the actual probe script detects embedded and direct DNS bypass independently',async()=>{
 for(const reachableDns of [undefined,'127.0.0.11','1.1.1.1']){
  const testedServers:string[]=[];let output='';
  const processFixture={exitCode:0,stdout:{write:(value:string)=>{output+=value;}}};
  class Resolver{
   server='';
   setServers(servers:string[]){assert.equal(servers.length,1);this.server=servers[0]!;testedServers.push(this.server);}
   async resolve4(name:string){assert.equal(name,'example.com');if(this.server!==reachableDns)throw new Error('synthetic denial');return['192.0.2.1'];}
  }
  const modules:Record<string,unknown>={
   'node:net':{connect:({host,port}:{host:string;port:number})=>{const socket=new EventEmitter() as EventEmitter&{destroy():void};socket.destroy=()=>{};queueMicrotask(()=>socket.emit(host==='172.30.0.1'&&port===4301?'connect':'error'));return socket;}},
   'node:dns':{promises:{Resolver}},
   'node:fs':{existsSync:()=>false,readFileSync:()=> '1'},
  };
  await runInNewContext(NETWORK_PROBE,{require:(name:string)=>{assert.ok(Object.hasOwn(modules,name));return modules[name];},process:processFixture,setTimeout,clearTimeout});
  assert.deepEqual(testedServers,['127.0.0.11','1.1.1.1']);
  assert.equal((JSON.parse(output) as {dnsDenied:boolean}).dnsDenied,reachableDns===undefined);
  assert.equal(processFixture.exitCode,reachableDns===undefined?0:1);
 }
});
