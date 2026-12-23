export type ObservationSearch={range:'1h'|'6h'|'24h'|'7d';group?:'None'|'Api'|'Application'|'Destination'|'Status';policy?:string;decision?:string;api?:string;app?:string;destination?:string;status?:string;duration?:number;maxDuration?:number;keyword?:string;outcome?:string;trace?:string;cursor?:string;ip?:string;end?:string;page?:number;all?:boolean;sort?:string;trend?:string};
export function parseObservationSearch(search:string):ObservationSearch;
export function serializeObservationSearch(state:ObservationSearch):string;
export function observationRange(state:ObservationSearch,now?:Date):{start:string;end:string};
export type ObservationRequest={signal:AbortSignal;cursor?:string;controller:AbortController};
export function createObservationGate():{begin(scope:string,cursor?:string):ObservationRequest;isCurrent(request:ObservationRequest):boolean;dispose():void};
export function metricDisplay(metric:{value:number|null;unit:string;state?:string}):string;
export function chartSegments(points:{time:string;value:number|null}[]):{time:string;value:number}[][];
type ObservationPage='logs'|'traces'|'metrics';
export function resetObservationScopeSearch(search:string,kind:string,page?:ObservationPage):string;
export const observationIdPattern:string;
export const policyDecisions:readonly string[];
export function hasInvalidObservationFilter(query:ObservationSearch):boolean;
export function readObservationLink(search:string,kind:ObservationPage):{query:ObservationSearch;resetRequired:boolean;invalid:boolean};

export function rankingMetrics(group:ObservationSearch['group']):string[];
