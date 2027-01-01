import { afterEach, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { app } from '@/app';
import { homeViewToken } from '@/lib/adultView';
import { guardedFetch } from '@/lib/requestGuard';
import { __setYouTubeBrowseForTests } from '@/routes/youtubeBrowse';
import { YouTubePictureCache, rememberAvatar } from '@/youtube/pictures';

const token=homeViewToken();
const calls: any[]=[];
const page={items:[{id:'fixture0001',type:'video',title:'Fixture'}],continuation:'next-token'};
const reader:any={route:'direct',search:async(...a:any[])=>{calls.push(['search',...a]);return page;},channel:async()=>({header:{id:'UC1234567890123456789012',title:'Channel',avatar:['https://yt3.ggpht.com/a.jpg']},...page}),playlist:async()=>page,comments:async()=>({items:[{id:'comment1',type:'comment',text:'hello',author:'A'}]}),related:async()=>page};
const post=(path:string,body:any,auth=true)=>guardedFetch((r)=>app.fetch(r))(new Request(`http://127.0.0.1:8770/stack/v1/youtube${path}`,{method:'POST',headers:{host:'127.0.0.1:8770','content-type':'application/json',...(auth?{'x-maipai-home-token':token}:{})},body:JSON.stringify(body)}),null);
afterEach(()=>{__setYouTubeBrowseForTests(null);});

test('browse routes return parsed rows and pass search safety/filter options',async()=>{__setYouTubeBrowseForTests({readerFactory:(()=>reader) as any});for(const [path,body] of [['/search',{query:'trees'}],['/channel',{id:'UC1234567890123456789012'}],['/playlist',{id:'PLfixture'}],['/comments',{video:'fixture0001'}],['/related',{video:'fixture0001'}]] as any){const response=await post(path,body);expect(response.status).toBe(200);expect((await response.json() as any).items.length).toBeGreaterThan(0);}expect(calls[0][2]).toMatchObject({audience:'child',filter:'all',safe:'strict'});});
test('browse refuses a missing Home token',async()=>{const response=await post('/search',{query:'fixture'},false);expect(response.status).toBe(401);});
test('image refuses unknown channel and never accepts a caller URL',async()=>{let sent=0;const root=await mkdtemp(join(tmpdir(),'youtube-pictures-'));try{const cache=new YouTubePictureCache(root,(async()=>{sent++;return new Response(new Uint8Array([1]),{headers:{'content-type':'image/jpeg'}});}) as any);__setYouTubeBrowseForTests({readerFactory:(()=>reader) as any,pictures:cache});let response=await post('/image',{kind:'channel',id:'UC9999999999999999999999'});expect(response.status).toBe(404);expect(sent).toBe(0);rememberAvatar('UC1234567890123456789012',['https://yt3.ggpht.com/a.jpg']);response=await post('/image',{kind:'channel',id:'UC1234567890123456789012',url:'https://attacker.invalid/x'});expect(response.status).toBe(200);expect(sent).toBe(1);}finally{await rm(root,{recursive:true,force:true});}});
test('channel art comes from the channel header, never from a video row',async()=>{const id='UC5555555555555555555555';const addresses:string[]=[];const root=await mkdtemp(join(tmpdir(),'youtube-pictures-'));try{const cache=new YouTubePictureCache(root,(async(_p:string,url:string)=>{addresses.push(url);return new Response(new Uint8Array([1]),{headers:{'content-type':'image/jpeg'}});}) as any);const art={...reader,channel:async()=>({header:{id,title:'Channel',avatar:[{url:'https://yt3.ggpht.com/avatar.jpg'}]},items:[{id:'fixture0001',type:'video',channel_id:id,thumbnails:['https://i.ytimg.com/vi/fixture0001/x.jpg']}]})};__setYouTubeBrowseForTests({readerFactory:(()=>art) as any,pictures:cache});expect((await post('/channel',{id})).status).toBe(200);expect((await post('/image',{kind:'channel',id})).status).toBe(200);expect(addresses).toEqual(['https://yt3.ggpht.com/avatar.jpg']);}finally{await rm(root,{recursive:true,force:true});}});
