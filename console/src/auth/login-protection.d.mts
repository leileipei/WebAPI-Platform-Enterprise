export function loginRetryAfterSeconds(value:unknown):number|undefined;
export function loginProtectionMessage(code:unknown,retryAfterSeconds?:number):string|undefined;
export function createLoginFailureCounter():(username:string,error:{status:number;code?:string})=>number|undefined;
