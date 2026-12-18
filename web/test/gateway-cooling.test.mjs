import test from "node:test";import assert from "node:assert/strict";import fs from "node:fs";
import {createApiClient} from "../src/core/api-client.js";
test("missing app header => NODE_COOLING",async()=>{let called=0;const api=createApiClient({onNodeCooling:()=>called++,fetchImpl:async()=>new Response("<html>cooling</html>",{status:200,headers:{"Content-Type":"text/html"}})});api.setGatewayMode(true);await assert.rejects(()=>api.getHealth(),e=>e.code==="NODE_COOLING");assert.equal(called,1);});
test("main escape wiring",()=>{const s=fs.readFileSync(new URL("../src/main.js",import.meta.url),"utf8");assert.match(s,/sw-escape\.js/);assert.match(s,/og_force_logout_pending/);assert.match(s,/退出并回登录页切换其他账号/);});
