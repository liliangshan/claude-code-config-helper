/** @file Remote question ownership, validation, local/remote races and delivery-failure regression tests. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { registerQuestion, remoteQuestions, answerQuestion, removeQuestion, clearQuestions, questionAnswers, boundedQuestions } from '../questions';

const input={questions:[{question:'Choose one?',header:'Choice',options:[{label:'A',description:'First'},{label:'B'}]},{question:'Choose several?',multiSelect:true,options:[{label:'C'},{label:'D'}]}]};

test('remote answers preserve original labels, custom text and notes and consume only once',async()=>{
 const owner={},other={};let calls=0,closed=0;let output:any;
 registerQuestion(owner,'local-id',input,()=>true,(answers,notes)=>{calls++;output={answers,notes};},()=>{closed++;});
 const prompt=remoteQuestions(owner)[0];assert.equal(remoteQuestions(other).length,0);
 await assert.rejects(answerQuestion(other,prompt.id,[{selected:[0]},{selected:[0]}]),/QUESTION_EXPIRED/);
 await answerQuestion(owner,prompt.id,[{selected:[1]},{selected:[0,1],text:'custom'}],'note');
 assert.deepEqual({...output.answers},{'Choose one?':'B','Choose several?':'C, D, custom'});assert.equal(output.notes,'note');
 await assert.rejects(answerQuestion(owner,prompt.id,[{selected:[0]},{selected:[0]}]),/QUESTION_EXPIRED/);
 assert.equal(calls,1);assert.equal(closed,1);assert.deepEqual(remoteQuestions(owner),[]);
});

test('local answers and invalidated adapters fence later remote choices',async()=>{
 const owner={};let current=true,answered=0;
 registerQuestion(owner,'local',input,()=>current,()=>{answered++;},()=>{});
 const id=remoteQuestions(owner)[0].id;removeQuestion(owner,'local');await assert.rejects(answerQuestion(owner,id,[{selected:[0]},{selected:[0]}]),/QUESTION_EXPIRED/);
 registerQuestion(owner,'next',input,()=>current,()=>{answered++;},()=>{});current=false;assert.deepEqual(remoteQuestions(owner),[]);assert.equal(answered,0);
 clearQuestions(owner);
});

test('invalid answers never consume the question and stdin failure never becomes an acknowledgement',async()=>{
 const owner={};registerQuestion(owner,'request',input,()=>true,async()=>{throw new Error('WRITE_FAILED');},()=>{});
 const prompt=remoteQuestions(owner)[0];
 for(const selections of [[{selected:[0,1]},{selected:[0]}],[{selected:[99]},{selected:[]}],[{selected:[]},{selected:[]}]])await assert.rejects(answerQuestion(owner,prompt.id,selections),/INVALID_ANSWER/);
 assert.equal(remoteQuestions(owner).length,1);
 await assert.rejects(answerQuestion(owner,prompt.id,[{selected:[0]},{selected:[1]}]),/WRITE_FAILED/);assert.deepEqual(remoteQuestions(owner),[]);
});

test('question and free-text bounds fail closed, preserving notes-only replies and literal markup',()=>{
 assert.equal(boundedQuestions({questions:[{question:'Q',options:[]}]}),undefined);
 assert.equal(boundedQuestions({questions:Array(5).fill(input.questions[0])}),undefined);
 const prompt={id:'fixture',questions:boundedQuestions(input)!};
 assert.throws(()=>questionAnswers(prompt,[{selected:[0,0]},{selected:[]}]),/INVALID_ANSWER/);
 assert.throws(()=>questionAnswers(prompt,[{selected:[0]},{selected:[0]}],'x'.repeat(4001)),/INVALID_ANSWER/);
 const reply=questionAnswers(prompt,[{selected:[],text:'<script>literal</script>'},{selected:[]}],'notes');
 assert.equal(reply.answers['Choose one?'],'<script>literal</script>');assert.equal(reply.answers['Choose several?'],'(notes only)');
});
