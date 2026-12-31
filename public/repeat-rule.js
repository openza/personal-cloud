// Openza's own repeat rule, the same one the desktop app stores in a task's recurrenceRule
// (Openza.Tasks.Core RepeatRule). Text without the version prefix belongs to another app and is
// never read. Rules work on calendar days only; a day is "YYYY-MM-DD".

export const repeatPrefix='openza-repeat/1;';
const maxInterval=999,maxCount=999,lastWeek=-1;
const dayCodes=['SU','MO','TU','WE','TH','FR','SA'];
const dayNamesShort=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
const dayNames=['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
const monthNames=['January','February','March','April','May','June','July','August','September','October','November','December'];
const monthShort=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const frequencies={DAILY:'daily',WEEKLY:'weekly',MONTHLY:'monthly',YEARLY:'yearly'};

const mondayIndex=weekday=>(weekday+6)%7;
const daysInMonth=(year,month)=>new Date(Date.UTC(year,month,0)).getUTCDate();

/** A calendar day as a whole number of days, so sums never meet clock changes. */
export function dayNumber(text){
  const match=/^(\d{4})-(\d{2})-(\d{2})$/.exec(text??'');
  if(!match)return null;
  const [year,month,day]=match.slice(1).map(Number);
  if(month<1||month>12||day<1||day>daysInMonth(year,month))return null;
  return Math.round(Date.UTC(year,month-1,day)/86400000);
}
const lastDay=Math.round(Date.UTC(9999,11,31)/86400000);
export function dayText(number){return new Date(number*86400000).toISOString().slice(0,10);}
const parts=number=>{const date=new Date(number*86400000);return {year:date.getUTCFullYear(),month:date.getUTCMonth()+1,day:date.getUTCDate(),weekday:date.getUTCDay()};};
const make=(year,month,day)=>Math.round(Date.UTC(year,month-1,day)/86400000);
// Like .NET DateOnly.AddMonths and AddYears: a day the month lacks becomes its last day.
function addMonths(number,months){const {year,month,day}=parts(number);const index=year*12+month-1+months;const y=Math.floor(index/12),m=index%12+1;return make(y,m,Math.min(day,daysInMonth(y,m)));}

function sortDays(days){return [...new Set(days)].sort((a,b)=>mondayIndex(a)-mondayIndex(b));}
function readInt(text,allowNegative=false){
  if(!(allowNegative?/^-?\d+$/:/^\d+$/).test(text))return null;
  const value=Number(text);
  return Number.isSafeInteger(value)&&value<=2147483647&&value>=-2147483648&&String(value)===text?value:null;
}

function problem(rule){
  if(rule.interval<1||rule.interval>maxInterval)return `Repeat every 1 to ${maxInterval}.`;
  if(rule.count!==null&&(rule.count<1||rule.count>maxCount))return `Repeat count must be 1 to ${maxCount}.`;
  if(rule.count!==null&&rule.until!==null)return 'Choose an end date or a count, not both.';
  if(rule.until!==null){const year=Number(rule.until.slice(0,4));if(year<2000||year>9000)return 'End date is out of range.';}
  const hasDays=rule.weekdays.length>0,hasMonthDay=rule.monthDay!==null,hasWeek=rule.weekOfMonth!==null,hasMonth=rule.month!==null;
  if(rule.mode==='after')return hasDays||hasMonthDay||hasWeek||hasMonth?'A repeat after finishing has no weekdays or days of the month.':null;
  switch(rule.frequency){
    case 'daily':return hasDays||hasMonthDay||hasWeek||hasMonth?'A daily repeat has no weekdays or days of the month.':null;
    case 'weekly':if(!hasDays)return 'Choose at least one weekday.';return hasMonthDay||hasWeek||hasMonth?'A weekly repeat has no days of the month.':null;
    case 'monthly':
      if(hasMonth)return 'A monthly repeat has no month.';
      if(!hasWeek)return !(rule.monthDay>=1&&rule.monthDay<=31)||hasDays?'Choose a day of the month from 1 to 31.':null;
      return hasMonthDay||rule.weekdays.length!==1||!((rule.weekOfMonth>=1&&rule.weekOfMonth<=4)||rule.weekOfMonth===lastWeek)?'Choose the first to fourth or last weekday of the month.':null;
    default:
      return hasDays||hasWeek||!(rule.month>=1&&rule.month<=12)||rule.monthDay===null||rule.monthDay<1||rule.monthDay>daysInMonth(2024,rule.month)?'Choose a valid day of the year.':null;
  }
}

/**
 * The rule, or null for text that is not a valid Openza repeat.
 * @param {unknown} value
 * @returns {any}
 */
export function parseRepeatRule(value){
  if(typeof value!=='string'||!value.startsWith(repeatPrefix))return null;
  const seen=new Set();
  const rule={frequency:null,interval:1,mode:'schedule',weekdays:[],monthDay:null,weekOfMonth:null,month:null,until:null,count:null};
  for(const part of value.slice(repeatPrefix.length).split(';')){
    const separator=part.indexOf('=');
    if(separator<=0||separator===part.length-1)return null;
    const key=part.slice(0,separator),text=part.slice(separator+1);
    if(seen.has(key))return null;
    seen.add(key);
    switch(key){
      case 'FREQ':if(!Object.hasOwn(frequencies,text))return null;rule.frequency=frequencies[text];break;
      case 'INTERVAL':{const n=readInt(text);if(n===null)return null;rule.interval=n;break;}
      case 'MODE':if(text==='SCHEDULE')rule.mode='schedule';else if(text==='AFTER')rule.mode='after';else return null;break;
      case 'BYDAY':{const days=[];for(const code of text.split(',')){const index=dayCodes.indexOf(code);if(index<0)return null;days.push(index);}if(new Set(days).size!==days.length)return null;rule.weekdays=sortDays(days);break;}
      case 'BYMONTHDAY':{const n=readInt(text);if(n===null)return null;rule.monthDay=n;break;}
      case 'BYSETPOS':{const n=readInt(text,true);if(n===null)return null;rule.weekOfMonth=n;break;}
      case 'BYMONTH':{const n=readInt(text);if(n===null)return null;rule.month=n;break;}
      case 'UNTIL':if(dayNumber(text)===null)return null;rule.until=text;break;
      case 'COUNT':{const n=readInt(text);if(n===null)return null;rule.count=n;break;}
      default:return null;
    }
  }
  if(rule.frequency===null||problem(rule)!==null)return null;
  return Object.freeze({...rule,weekdays:Object.freeze(rule.weekdays)});
}

export function isOpenzaRepeat(value){return parseRepeatRule(value)!==null;}

/** The canonical text, exactly as the desktop app writes it. */
export function formatRepeatRule(rule){
  let text=repeatPrefix+'FREQ='+rule.frequency.toUpperCase();
  if(rule.interval!==1)text+=';INTERVAL='+rule.interval;
  if(rule.mode==='after')text+=';MODE=AFTER';
  if(rule.weekdays.length)text+=';BYDAY='+rule.weekdays.map(day=>dayCodes[day]).join(',');
  if(rule.weekOfMonth!==null)text+=';BYSETPOS='+rule.weekOfMonth;
  if(rule.month!==null)text+=';BYMONTH='+rule.month;
  if(rule.monthDay!==null)text+=';BYMONTHDAY='+rule.monthDay;
  if(rule.until!==null)text+=';UNTIL='+rule.until;
  if(rule.count!==null)text+=';COUNT='+rule.count;
  return text;
}

/** The rule the next round carries: one fewer round left when counted. */
export function ruleForNextRound(rule){return rule.count!==null&&rule.count>1?{...rule,count:rule.count-1}:rule;}

function inMonth(rule,year,month){
  if(rule.weekOfMonth!==null){
    const weekday=rule.weekdays[0];
    if(rule.weekOfMonth===lastWeek){const last=make(year,month,daysInMonth(year,month));return last-((parts(last).weekday-weekday+7)%7);}
    const first=make(year,month,1);
    return first+((weekday-parts(first).weekday+7)%7)+7*(rule.weekOfMonth-1);
  }
  return make(year,month,Math.min(rule.monthDay,daysInMonth(year,month)));
}

function stepAfter(rule,day,allowSamePeriod){
  const p=parts(day);
  switch(rule.frequency){
    case 'daily':return day+rule.interval;
    case 'weekly':{
      const weekStart=day-mondayIndex(p.weekday);
      if(allowSamePeriod)for(const weekday of rule.weekdays){const candidate=weekStart+mondayIndex(weekday);if(candidate>day)return candidate;}
      return weekStart+7*rule.interval+mondayIndex(rule.weekdays[0]);
    }
    case 'monthly':{
      const same=inMonth(rule,p.year,p.month);
      if(allowSamePeriod&&same>day)return same;
      const next=parts(addMonths(make(p.year,p.month,1),rule.interval));
      return inMonth(rule,next.year,next.month);
    }
    default:{
      const same=inMonth(rule,p.year,rule.month);
      if(allowSamePeriod&&same>day)return same;
      return inMonth(rule,p.year+rule.interval,rule.month);
    }
  }
}

function add(rule,day,amount){
  switch(rule.frequency){
    case 'daily':return day+amount;
    case 'weekly':return day+7*amount;
    case 'monthly':return addMonths(day,amount);
    default:return addMonths(day,12*amount);
  }
}

/**
 * The date of the round after the one dated `current` (or null), finished on `finishedOn`.
 * On a schedule the result is after both days, so finishing late gives one next round, not a
 * backlog. Null when the repeat has ended by its end date or count.
 */
export function nextRepeatDate(rule,current,finishedOn){
  if(rule.count===1)return null;
  const finished=dayNumber(finishedOn);
  if(finished===null)throw new RangeError('finishedOn must be a day.');
  let next;
  if(rule.mode==='after')next=add(rule,finished,rule.interval);
  else{
    const from=current===null||current===undefined?finished:dayNumber(current);
    if(from===null)throw new RangeError('current must be a day.');
    // A round moved earlier still counts for its own week, month or year. Weekly repeats on
    // several days continue with the next chosen day.
    next=stepAfter(rule,from,rule.frequency==='weekly'&&rule.weekdays.length>1);
    const limit=Math.max(finished,from);
    for(let steps=0;next<=limit;steps++){if(steps>100000)return null;next=stepAfter(rule,next,true);}
  }
  // Dates stop at the last one a task can hold.
  if(next>lastDay)return null;
  return rule.until!==null&&next>dayNumber(rule.until)?null:dayText(next);
}

/**
 * The next round's Date and Deadline: the Date follows the repeat and a Deadline keeps its
 * distance from it. A task with only a Deadline repeats the Deadline. Null when the repeat ends.
 * @param {any} rule
 * @param {{plannedOn?: string|null, deadlineOn?: string|null}} dates
 * @param {string} finishedOn
 * @returns {{plannedOn: string|null, deadlineOn: string|null}|null}
 */
export function nextRoundDates(rule,{plannedOn=null,deadlineOn=null},finishedOn){
  if(plannedOn===null&&deadlineOn!==null){const next=nextRepeatDate(rule,deadlineOn,finishedOn);return next===null?null:{plannedOn:null,deadlineOn:next};}
  const next=nextRepeatDate(rule,plannedOn,finishedOn);
  if(next===null)return null;
  return {plannedOn:next,deadlineOn:deadlineOn!==null&&plannedOn!==null?dayText(dayNumber(next)+dayNumber(deadlineOn)-dayNumber(plannedOn)):null};
}

const ordinal=day=>{const suffix=[11,12,13].includes(day%100)?'th':({1:'st',2:'nd',3:'rd'})[day%10]??'th';return day+suffix;};
const weekName=week=>({1:'first',2:'second',3:'third',4:'fourth'})[week]??'last';

/** Everyday words, such as "Every weekday" or "Every month on the 31st". */
export function describeRepeatRule(rule){
  let text;
  if(rule.mode==='after'){
    const unit={daily:'day',weekly:'week',monthly:'month',yearly:'year'}[rule.frequency];
    text=`${rule.interval===1?`1 ${unit}`:`${rule.interval} ${unit}s`} after finishing`;
  }else switch(rule.frequency){
    case 'daily':text=rule.interval===1?'Every day':`Every ${rule.interval} days`;break;
    case 'weekly':{
      const days=rule.weekdays;
      if(rule.interval===1&&days.length===5&&!days.includes(0)&&!days.includes(6)){text='Every weekday';break;}
      if(rule.interval===1&&days.length===7){text='Every day';break;}
      const names=days.length===1?dayNames[days[0]]:days.map(day=>dayNamesShort[day]).join(', ');
      text=rule.interval===1?`Every ${names}`:`Every ${rule.interval} weeks on ${names}`;break;
    }
    case 'monthly':{
      const every=rule.interval===1?'Every month':`Every ${rule.interval} months`;
      text=rule.weekOfMonth!==null?`${every} on the ${weekName(rule.weekOfMonth)} ${dayNames[rule.weekdays[0]]}`:`${every} on the ${ordinal(rule.monthDay)}`;break;
    }
    default:{
      const date=`${rule.monthDay} ${monthNames[rule.month-1]}`;
      text=rule.interval===1?`Every year on ${date}`:`Every ${rule.interval} years on ${date}`;
    }
  }
  if(rule.until!==null){const p=parts(dayNumber(rule.until));text+=`, until ${p.day} ${monthShort[p.month-1]} ${p.year}`;}
  if(rule.count!==null)text+=rule.count===1?', last time':`, ${rule.count} times left`;
  return text;
}

/** "Mon 28 Dec", for messages about the next round. */
export function shortDay(text){const p=parts(dayNumber(text));return `${dayNamesShort[p.weekday]} ${p.day} ${monthShort[p.month-1]}`;}

/** The desktop's and the cloud's ID for the round after `roundId`, at `attempt` 0 to 7. */
export async function nextRoundId(roundId,attempt=0){
  const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(`openza-repeat-next/${roundId}/${attempt}`));
  return 'task_'+[...new Uint8Array(hash)].map(b=>b.toString(16).padStart(2,'0')).join('').slice(0,32);
}

/** A connected app's repeat in words, like the desktop app shows it. */
export function describeSourceRepeat(value){
  const rule=parseRepeatRule(value);
  if(rule)return describeRepeatRule(rule);
  // Microsoft To Do pattern names that Openza cannot run; other apps already send words.
  return ['daily','weekly','absoluteMonthly','relativeMonthly','absoluteYearly','relativeYearly'].includes(value)?'Repeats in Microsoft To Do':value;
}
