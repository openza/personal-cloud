import test from 'node:test';
import assert from 'node:assert/strict';
import {describeRepeatRule,describeSourceRepeat,formatRepeatRule,nextRepeatDate,nextRoundDates,parseRepeatRule,ruleForNextRound,shortDay} from '../public/repeat-rule.js';

// The same cases as the desktop's RepeatRuleTests, so both sides give every round the same date.
const P='openza-repeat/1;';
const rule=text=>{const parsed=parseRepeatRule(P+text);assert.ok(parsed,text);return parsed;};
const next=(text,current,finished)=>nextRepeatDate(rule(text),current,finished);

test('every weekday skips the weekend',()=>{
  assert.equal(next('FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR','2026-12-25','2026-12-25'),'2026-12-28');
  assert.equal(next('FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR','2026-12-28','2026-12-28'),'2026-12-29');
  assert.equal(describeRepeatRule(rule('FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR')),'Every weekday');
});

test('monthly on the 31st uses short months and returns to the 31st',()=>{
  const dates=[];let current='2027-01-31';
  for(let i=0;i<4;i++){current=next('FREQ=MONTHLY;BYMONTHDAY=31',current,current);dates.push(current);}
  assert.deepEqual(dates,['2027-02-28','2027-03-31','2027-04-30','2027-05-31']);
  assert.equal(next('FREQ=MONTHLY;BYMONTHDAY=31','2028-01-31','2028-01-31'),'2028-02-29');
  assert.equal(describeRepeatRule(rule('FREQ=MONTHLY;BYMONTHDAY=31')),'Every month on the 31st');
  // Plan: same task finished late on Fri 5 Mar goes on to Wed 31 Mar.
  assert.equal(next('FREQ=MONTHLY;BYMONTHDAY=31','2027-02-28','2027-03-05'),'2027-03-31');
});

test('finishing late on a schedule gives one next round after today',()=>{
  assert.equal(next('FREQ=WEEKLY;BYDAY=MO','2026-12-14','2026-12-24'),'2026-12-28');
  assert.equal(next('FREQ=WEEKLY;BYDAY=MO','2026-12-14','2026-12-21'),'2026-12-28');
  assert.equal(next('FREQ=DAILY','2026-12-01','2026-12-24'),'2026-12-25');
  assert.equal(next('FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR','2026-12-21','2026-12-24'),'2026-12-25');
  assert.equal(next('FREQ=WEEKLY;BYDAY=MO','2026-12-21','2026-12-28'),'2027-01-04');
});

test('finishing early keeps the schedule',()=>{
  assert.equal(next('FREQ=WEEKLY;BYDAY=MO','2026-12-28','2026-12-26'),'2027-01-04');
  assert.equal(next('FREQ=WEEKLY;BYDAY=MO','2026-12-28','2026-12-24'),'2027-01-04');
});

test('every 2 weeks stays in step when finished late',()=>{
  assert.equal(next('FREQ=WEEKLY;INTERVAL=2;BYDAY=MO','2027-01-04','2027-01-13'),'2027-01-18');
});

test('after finishing counts from the day it was finished',()=>{
  assert.equal(next('FREQ=DAILY;INTERVAL=3;MODE=AFTER','2026-12-10','2026-12-24'),'2026-12-27');
  assert.equal(next('FREQ=DAILY;INTERVAL=3;MODE=AFTER',null,'2026-12-24'),'2026-12-27');
  assert.equal(next('FREQ=DAILY;INTERVAL=3;MODE=AFTER','2026-12-28','2026-12-31'),'2027-01-03');
  assert.equal(describeRepeatRule(rule('FREQ=DAILY;INTERVAL=3;MODE=AFTER')),'3 days after finishing');
  assert.equal(next('FREQ=MONTHLY;MODE=AFTER','2027-01-01','2027-01-31'),'2027-02-28');
});

test('a moved round keeps the pattern',()=>{
  assert.equal(next('FREQ=WEEKLY;BYDAY=MO','2026-12-23','2026-12-23'),'2026-12-28');
  assert.equal(next('FREQ=MONTHLY;BYMONTHDAY=20','2027-01-15','2027-01-15'),'2027-02-20');
  assert.equal(next('FREQ=WEEKLY;BYDAY=WE','2026-12-21','2026-12-21'),'2026-12-30');
  assert.equal(next('FREQ=WEEKLY;BYDAY=MO','2027-01-06','2027-01-06'),'2027-01-11');
});

test('third Saturday and last Friday of the month',()=>{
  assert.equal(next('FREQ=MONTHLY;BYDAY=SA;BYSETPOS=3','2026-12-19','2026-12-19'),'2027-01-16');
  assert.equal(next('FREQ=MONTHLY;BYDAY=SA;BYSETPOS=3','2027-01-16','2027-01-16'),'2027-02-20');
  assert.equal(describeRepeatRule(rule('FREQ=MONTHLY;BYDAY=SA;BYSETPOS=3')),'Every month on the third Saturday');
  assert.equal(next('FREQ=MONTHLY;BYDAY=FR;BYSETPOS=-1','2026-12-25','2026-12-25'),'2027-01-29');
  assert.equal(next('FREQ=MONTHLY;BYDAY=FR;BYSETPOS=-1','2027-03-26','2027-03-26'),'2027-04-30');
});

test('every two weeks on two days',()=>{
  assert.equal(next('FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE','2026-12-21','2026-12-21'),'2026-12-23');
  assert.equal(next('FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE','2026-12-23','2026-12-23'),'2027-01-04');
  assert.equal(describeRepeatRule(rule('FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE')),'Every 2 weeks on Mon, Wed');
});

test('yearly on 29 February uses 28 February in other years',()=>{
  assert.equal(next('FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29','2028-02-29','2028-02-29'),'2029-02-28');
  assert.equal(next('FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29','2031-02-28','2031-02-28'),'2032-02-29');
  assert.equal(describeRepeatRule(rule('FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29')),'Every year on 29 February');
});

test('end date and count stop the repeat',()=>{
  assert.equal(next('FREQ=WEEKLY;BYDAY=MO;UNTIL=2027-01-04','2026-12-28','2026-12-28'),'2027-01-04');
  assert.equal(next('FREQ=WEEKLY;BYDAY=MO;UNTIL=2027-01-04','2027-01-04','2027-01-04'),null);
  const counted=rule('FREQ=DAILY;COUNT=2');
  assert.equal(nextRepeatDate(counted,'2026-12-24','2026-12-24'),'2026-12-25');
  const last=ruleForNextRound(counted);
  assert.equal(last.count,1);
  assert.equal(nextRepeatDate(last,'2026-12-25','2026-12-25'),null);
  assert.equal(describeRepeatRule(last),'Every day, last time');
  assert.equal(formatRepeatRule(last),P+'FREQ=DAILY;COUNT=1');
  assert.equal(describeRepeatRule(rule('FREQ=MONTHLY;BYMONTHDAY=31;UNTIL=2027-06-30')),'Every month on the 31st, until 30 Jun 2027');
});

test('a deadline keeps its distance and a deadline alone repeats',()=>{
  assert.deepEqual(nextRoundDates(rule('FREQ=WEEKLY;BYDAY=MO'),{plannedOn:'2027-01-04',deadlineOn:'2027-01-08'},'2027-01-04'),{plannedOn:'2027-01-11',deadlineOn:'2027-01-15'});
  assert.deepEqual(nextRoundDates(rule('FREQ=WEEKLY;BYDAY=MO'),{plannedOn:null,deadlineOn:'2027-01-04'},'2027-01-04'),{plannedOn:null,deadlineOn:'2027-01-11'});
  assert.deepEqual(nextRoundDates(rule('FREQ=DAILY'),{},'2027-01-04'),{plannedOn:'2027-01-05',deadlineOn:null});
  assert.equal(nextRoundDates(rule('FREQ=DAILY;COUNT=1'),{plannedOn:'2027-01-04'},'2027-01-04'),null);
});

test('valid rules round trip exactly as the desktop writes them',()=>{
  for(const text of ['FREQ=DAILY','FREQ=DAILY;INTERVAL=3;MODE=AFTER','FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE','FREQ=MONTHLY;BYMONTHDAY=31;UNTIL=2027-06-30',
    'FREQ=MONTHLY;BYDAY=SA;BYSETPOS=3;COUNT=5','FREQ=MONTHLY;BYDAY=FR;BYSETPOS=-1','FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29'])
    assert.equal(formatRepeatRule(rule(text)),P+text);
  // Weekdays are kept Monday first.
  assert.equal(formatRepeatRule(rule('FREQ=WEEKLY;BYDAY=WE,MO')),P+'FREQ=WEEKLY;BYDAY=MO,WE');
});

test('other text never parses',()=>{
  for(const text of [null,undefined,'','every monday','RRULE:FREQ=DAILY','openza-repeat/2;FREQ=DAILY',P,P+'FREQ=HOURLY',P+'FREQ=DAILY;FREQ=DAILY',
    P+'FREQ=DAILY;INTERVAL=0',P+'FREQ=DAILY;INTERVAL=01',P+'FREQ=DAILY;INTERVAL=1000',P+'FREQ=DAILY;BYDAY=MO',P+'FREQ=WEEKLY',
    P+'FREQ=WEEKLY;BYDAY=MO,MO',P+'FREQ=WEEKLY;BYDAY=XX',P+'FREQ=WEEKLY;BYDAY=MO;MODE=AFTER',P+'FREQ=MONTHLY',P+'FREQ=MONTHLY;BYMONTHDAY=32',
    P+'FREQ=MONTHLY;BYDAY=SA;BYSETPOS=5',P+'FREQ=MONTHLY;BYDAY=SA,SU;BYSETPOS=1',P+'FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30',
    P+'FREQ=DAILY;COUNT=2;UNTIL=2027-01-01',P+'FREQ=DAILY;UNTIL=2027-13-01',P+'FREQ=DAILY;TZID=UTC',P+'FREQ=DAILY;INTERVAL=+1'])
    assert.equal(parseRepeatRule(text),null,String(text));
});

test('dates stop at the last day a task can hold',()=>{
  assert.equal(next('FREQ=DAILY','9999-12-30','9999-12-30'),'9999-12-31');
  assert.equal(next('FREQ=DAILY','9999-12-31','9999-12-31'),null);
});

test('short day for messages',()=>{
  assert.equal(shortDay('2026-12-28'),'Mon 28 Dec');
});

test('a connected app repeat reads in words',()=>{
  assert.equal(describeSourceRepeat('openza-repeat/1;FREQ=DAILY'),'Every day');
  assert.equal(describeSourceRepeat('absoluteYearly'),'Repeats in Microsoft To Do');
  assert.equal(describeSourceRepeat('every 2 weeks'),'every 2 weeks');
});
