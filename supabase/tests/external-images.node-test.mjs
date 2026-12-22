import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import sharp from 'sharp'
import { trustedImageUrl,publicIpv4,normalizeExternalImage,readImageHttp,fetchExternalImage,createExternalImageLoader } from '../functions/game-engine/external-images.ts'
import { createGameHandler } from '../functions/game-engine/handler.ts'
import { createGameFixture,seedGameFixtures,singer } from './game-fixture.mjs'
import { createRoomHandler,RoomError } from '../functions/room-system/handler.ts'
import { nonce,hashToken } from '../functions/room-system/crypto.ts'

const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const jpeg=await sharp({create:{width:32,height:32,channels:3,background:'#abcdef'}}).withMetadata({exif:{IFD0:{ImageDescription:'SECRET ANSWER GPS SOURCE'}}}).jpeg().toBuffer()
const normalized=normalizeExternalImage(jpeg,'image/jpeg')
const url='https://upload.wikimedia.org/wikipedia/commons/a/ab/SECRET-ANSWER.jpg'
const record={url,sourceSha256:sha(jpeg),imageSha256:sha(normalized),mime:'image/jpeg'}
const response=(status='200 OK',body=jpeg,headers='')=>Buffer.concat([Buffer.from(`HTTP/1.1 ${status}\r\nContent-Type: image/jpeg\r\nContent-Length: ${body.length}\r\n${headers}\r\n`),body])
function transport(wire=response(),addresses=['208.80.153.240']){
  let connections=0,closed=0
  const calls=[]
  return {calls,get connections(){return connections},get closed(){return closed},resolve:async host=>{calls.push(['dns',host]);return addresses},connect:async(address,host)=>{
    connections++;calls.push(['tls',address,host]);let offset=0
    return {write:async buffer=>{calls.push(['write',new TextDecoder().decode(buffer)]);return buffer.length},read:async buffer=>{if(offset>=wire.length)return null;const count=Math.min(buffer.length,wire.length-offset);buffer.set(wire.subarray(offset,offset+count));offset+=count;return count},close:()=>closed++}
  }}
}
test('allowlists exact canonical Wikimedia HTTPS image paths, never arbitrary hosts or URLs',()=>{
  assert.equal(trustedImageUrl(url).hostname,'upload.wikimedia.org')
  assert.equal(trustedImageUrl(url.replace('upload.','thumb.')).hostname,'thumb.wikimedia.org')
  for(const unsafe of [url.replace('https:','http:'),url.replace('upload.wikimedia.org','upload.wikimedia.org.evil.test'),url.replace('upload.wikimedia.org','127.0.0.1'),url.replace('upload.wikimedia.org','[::1]'),url.replace('upload.wikimedia.org','i.kfs.io'),url.replace('upload.wikimedia.org','user@upload.wikimedia.org'),url+'?redirect=http://169.254.169.254',url+'#name',url.replace('.jpg','.svg'),url.replace('/a/ab/','/%2e%2e/'),url.replace('/a/ab/','/%0d%0a/'),url.replace('/a/ab/','/%5c/')])assert.throws(()=>trustedImageUrl(unsafe))
})
test('rejects all private, loopback, link-local, reserved, ambiguous and IPv6 addresses',()=>{
  for(const address of ['0.0.0.0','10.0.0.1','127.0.0.1','169.254.169.254','172.16.0.1','192.168.0.1','100.64.1.1','192.0.2.1','192.88.99.1','198.18.0.1','198.51.100.1','203.0.113.1','224.0.0.1','255.255.255.255','0177.0.0.1','2130706433','::1','::ffff:127.0.0.1'])assert.equal(publicIpv4(address),false,address)
  assert.equal(publicIpv4('208.80.153.240'),true)
})
test('strips EXIF/ICC and text losslessly while retaining decodable bounded JPEG pixels',async()=>{
  const metadata=await sharp(normalized).metadata()
  assert.ok(!metadata.exif&&!metadata.icc&&!metadata.xmp)
  assert.equal(metadata.width,32);assert.equal(metadata.height,32)
  assert.ok(!normalized.includes(Buffer.from('SECRET ANSWER')))
  assert.deepEqual(await sharp(normalized).raw().toBuffer(),await sharp(jpeg).raw().toBuffer())
})
test('rejects HTML, truncated data, oversized input and oversized decoded dimensions',async()=>{
  for(const image of [Buffer.from('<svg>SECRET</svg>'),jpeg.subarray(0,jpeg.length-1),Buffer.alloc(1048577)])assert.throws(()=>normalizeExternalImage(image,'image/jpeg'))
  const large=await sharp({create:{width:1025,height:32,channels:3,background:'red'}}).jpeg().toBuffer()
  assert.throws(()=>normalizeExternalImage(large,'image/jpeg'))
})
test('DNS is checked before a single pinned-IP connection with the original TLS hostname; no forwarded headers',async()=>{
  const upstream=transport();const image=await fetchExternalImage(record,upstream)
  assert.deepEqual(image.bytes,normalized)
  assert.deepEqual(upstream.calls.slice(0,2),[['dns','upload.wikimedia.org'],['tls','208.80.153.240','upload.wikimedia.org']])
  assert.ok(!/apikey|credential|Authorization|Forwarded/i.test(upstream.calls[2][1]))
  assert.equal(upstream.closed,1)
  const mixed=transport(response(),['208.80.153.240','10.0.0.1'])
  await assert.rejects(fetchExternalImage(record,mixed));assert.equal(mixed.connections,0)
})
test('403,404,redirects,429 and MIME spoofing fail closed with neutral errors',async()=>{
  for(const status of ['403 Forbidden','404 Not Found','301 Moved','302 Found','307 Redirect'])await assert.rejects(fetchExternalImage(record,transport(response(status))),error=>error.code==='IMAGE_SOURCE_UNAVAILABLE')
  await assert.rejects(fetchExternalImage(record,transport(response('429 Slow down'))),error=>error.code==='IMAGE_SOURCE_RATE_LIMITED')
  await assert.rejects(fetchExternalImage(record,transport(response().map((byte,index)=>index===0?0:byte))))
  await assert.rejects(fetchExternalImage({...record,mime:'image/webp'},transport()))
})
test('changed content or normalization hash is rejected even when the URL and status are valid',async()=>{
  await assert.rejects(fetchExternalImage({...record,sourceSha256:'a'.repeat(64)},transport()))
  await assert.rejects(fetchExternalImage({...record,imageSha256:'b'.repeat(64)},transport()))
})
test('header ambiguity, compressed bodies and incomplete chunked framing are rejected',()=>{
  for(const headers of ['Location: https://127.0.0.1/\r\n','Content-Encoding: gzip\r\n','Content-Length: 1\r\n','Transfer-Encoding: chunked\r\n'])assert.throws(()=>readImageHttp(response('200 OK',jpeg,headers)))
  const head='HTTP/1.1 200 OK\r\nContent-Type: image/jpeg\r\nTransfer-Encoding: chunked\r\n\r\n'
  const chunks=Buffer.concat([Buffer.from(`${head}${jpeg.length.toString(16)}\r\n`),jpeg,Buffer.from('\r\n0\r\n\r\n')])
  assert.deepEqual(readImageHttp(chunks).bytes,jpeg)
  assert.throws(()=>readImageHttp(chunks.subarray(0,chunks.length-5)))
})
test('DNS/network timeout is bounded, without fallback fetch or relaxed DNS',async()=>{
  const upstream=transport();upstream.resolve=()=>new Promise(()=>{})
  await assert.rejects(fetchExternalImage(record,upstream,10),error=>error.code==='IMAGE_SOURCE_TIMEOUT')
  assert.equal(upstream.connections,0)
})
test('bounded per-isolate loader coalesces same-image requests and caches only verified bytes',async()=>{
  const upstream=transport();const loader=createExternalImageLoader(upstream)
  await Promise.all([loader(record),loader(record)])
  await loader(record);assert.equal(upstream.connections,1)
  await assert.rejects(loader({...record,sourceSha256:'0'.repeat(64)}))
  assert.equal(upstream.connections,2)
})
test('external-only 15-question game keeps group selection, C history, snapshots, RPC privileges and filtered Player responses',async()=>{
  const fixture=await createGameFixture()
  try{
    await seedGameFixtures(fixture.database,15)
    await fixture.database.exec('DELETE FROM public.game_image_assets')
    const group='20000000-0000-4000-8000-000000000004'
    const rights={format:'guess-who-image-rights-v1',author:'SYNTHETIC FIXTURE',evidenceUrl:'https://commons.wikimedia.org/wiki/File:LOCAL_TEST_ONLY.jpg',reviewedBy:'LOCAL SYNTHETIC TEST ONLY',subjectReviewed:true,rightsReviewed:true}
    await fixture.database.query(`UPDATE public.celebrities SET image_url=$1`,[url])
    await fixture.database.query(`INSERT INTO public.game_external_images(celebrity_id,image_url,source_sha256,image_sha256,mime,width,height,byte_length,rights,reviewed_at,valid_until,is_approved) SELECT id,$1,$2,$3,'image/jpeg',32,32,$4,$5::jsonb,now(),now()+interval '30 days',true FROM public.celebrities`,[url,record.sourceSha256,record.imageSha256,normalized.length,JSON.stringify(rights)])
    await fixture.database.query(`INSERT INTO public.celebrity_question_groups SELECT id,$1 FROM public.celebrities`,[group])
    const groupRpc=(action,input)=>fixture.database.transaction(async tx=>{await tx.exec('SET LOCAL ROLE service_role');return(await tx.query('SELECT public.room_group_action($1,$2::jsonb) AS data',[action,JSON.stringify(input)])).rows[0].data})
    const roomHandler=createRoomHandler(fixture.config,{rateLimit:input=>fixture.rpc('rate','',input),action:(action,input)=>fixture.rpc('room',action,input),groupAction:groupRpc})
    const invoke=async(handler,action,input,headers={})=>{
      const response=await handler(new Request(`https://edge.invalid/${action}`,{method:'POST',headers:{origin:fixture.config.origins[0],apikey:'sb_publishable_fixture','content-type':'application/json',...headers},body:JSON.stringify(input)}));return{status:response.status,response,body:response.headers.get('content-type')==='application/json'?await response.json():null}
    }
    const host=(await invoke(roomHandler,'host-session',{mode:'bootstrap',bootstrapKey:nonce()})).body.data
    const options=await invoke(roomHandler,'get-question-groups',{}, {'x-host-credential':host.credential})
    assert.equal(options.body.data.groups.find(value=>value.id===group).available,15)
    const room=(await invoke(roomHandler,'create-room',{groupIds:[group],requestKey:nonce()},{'x-host-credential':host.credential})).body.data
    const player=(await invoke(roomHandler,'join-room',{roomCode:room.room.code,nickname:'LOCAL ONLY',joinKey:nonce()})).body.data
    const input={room_code:room.room.code,host_hash:await hashToken('host',host.credential),room_token_hash:await hashToken('room',room.hostToken)}
    const playerHeaders={'x-player-session':player.playerSession}
    const handler=createGameHandler(fixture.config,{rateLimit:input=>fixture.rpc('rate','',input),action:(action,input)=>fixture.rpc('game',action,input)},createExternalImageLoader(transport()))
    let state=await fixture.rpc('game','start-game',input)
    const hidden=await invoke(handler,'get-game-state',{roomCode:room.room.code},playerHeaders)
    assert.equal(hidden.status,200)
    assert.deepEqual(Object.keys(hidden.body.data.question).sort(),['id','number','revealed'])
    assert.ok(!/SECRET|wikimedia|Sha256|imageSource|PRIVATE ANSWER/.test(JSON.stringify(hidden.body)))
    const picture=await invoke(handler,'get-question-image',{roomCode:room.room.code,questionId:state.question.id},playerHeaders)
    assert.equal(picture.status,200);assert.equal(picture.response.headers.get('content-type'),'image/jpeg')
    assert.equal(picture.response.headers.get('content-disposition'),'inline; filename="photo.jpg"')
    assert.deepEqual(new Uint8Array(await picture.response.arrayBuffer()),normalized)
    for(let number=1;number<=15;number++){
      assert.equal(state.question.number,number)
      state=await fixture.rpc('game','reveal-answer',{...input,question_id:state.question.id})
      if(number<15)state=await fixture.rpc('game','next-question',{...input,question_id:state.question.id})
    }
    await assert.rejects(fixture.rpc('game','next-question',{...input,question_id:state.question.id}),error=>error.code==='LAST_QUESTION')
    await fixture.rpc('game','finish-game',{...input,question_id:state.question.id})
    assert.equal((await fixture.database.query('SELECT count(DISTINCT celebrity_id)::int AS count FROM public.room_questions WHERE external_image_id IS NOT NULL AND game_image_id IS NULL')).rows[0].count,15)
    assert.equal((await fixture.database.query('SELECT count(*)::int AS count FROM public.host_question_history')).rows[0].count,15)
    assert.equal((await groupRpc('get-question-groups',{host_hash:input.host_hash})).groups.find(value=>value.id===group).available,0)
    for(const role of ['anon','authenticated'])assert.equal((await fixture.database.query("SELECT has_table_privilege($1,'public.game_external_images','SELECT') AS allowed,has_function_privilege($1,'public.game_engine_image_available(uuid)','EXECUTE') AS callable",[role])).rows[0].allowed,false)
    await fixture.database.exec('UPDATE public.game_external_images SET valid_until=now()-interval \'1 day\',reviewed_at=now()-interval \'2 days\'')
    assert.equal((await fixture.database.query('SELECT public.game_engine_image_available(id) AS available FROM public.celebrities LIMIT 1')).rows[0].available,false)
  }finally{await fixture.close()}
})
