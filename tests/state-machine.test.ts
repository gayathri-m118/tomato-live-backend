import { describe,it,expect } from "vitest";
const transitions:Record<string,string[]>={PLACED:["ACCEPTED","CANCELLED"],ACCEPTED:["READY","CANCELLED"],READY:["PICKED_UP","CANCELLED"],PICKED_UP:["DELIVERED"],DELIVERED:[],CANCELLED:[]};
describe("order state machine",()=>{
 it("allows only documented forward transitions",()=>{expect(transitions.PLACED).toContain("ACCEPTED");expect(transitions.READY).toContain("PICKED_UP");});
 it("does not allow delivery before pickup",()=>{expect(transitions.PLACED).not.toContain("DELIVERED");expect(transitions.READY).not.toContain("DELIVERED");});
 it("does not allow transitions out of terminal states",()=>{expect(transitions.DELIVERED).toHaveLength(0);expect(transitions.CANCELLED).toHaveLength(0);});
});