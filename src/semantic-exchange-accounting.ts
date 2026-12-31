import { AsyncLocalStorage } from "node:async_hooks";

export type ExchangeEvent = "denied" | "intent" | "returned" | "discarded" | "failed";
type Observer = (event:ExchangeEvent)=>void;
const current = new AsyncLocalStorage<Observer>();

// Consume once per adapter invocation. No source data or job IDs in the wire format.
export function observeExchange<T>(record:Observer, invoke:()=>Promise<T>):Promise<T>{
  let taken=false;
  return current.run(event=>{
    if(event==="intent"){
      if(taken)throw Error("duplicate_exchange");
      taken=true;
    }
    record(event);
  },invoke);
}
export function exchangeObserver(){return current.getStore();}
