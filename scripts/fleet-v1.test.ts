import test from "node:test";
import assert from "node:assert/strict";
import vectors from "../fixtures/fleet-v1.json" with {type:"json"};
import {verifyFleet} from "../src/contracts/fleet-v1.ts";

test("signed bytes bind each header, route, query, body, key and clock",async()=>{
 for(const v of vectors){
  const headers={...v.headers,"x-fleet-signature":v.signature};
  const check=(changes:Record<string,string>={},url=v.url,body=v.body,time=1800000000000,key=v.publicKey)=>verifyFleet(new Request(url,{method:v.method,headers:{...headers,...changes},body:body||undefined}),key,time);
  assert.ok(await check());
  for(const name of Object.keys(headers))assert.equal(await check({[name]:headers[name as keyof typeof headers]+"x"}),false);
  assert.equal(await check({},v.url+"?extra"),false);
  if(v.body)assert.equal(await check({},v.url,v.body+" "),false);
  assert.equal(await check({},v.url,v.body,1800000300001),false);
  assert.equal(await check({},v.url,v.body,1800000000000,"00".repeat(32)),false);
 }
});
