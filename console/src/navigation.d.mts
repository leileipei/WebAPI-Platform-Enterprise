export function allowNavigation(target?:Window):boolean;
export function navigate(path:string,committed?:boolean,target?:Window,pageState?:unknown):void;
export function bindNavigation(target:Window,onPath:(path:string,search:string)=>void):()=>void;
