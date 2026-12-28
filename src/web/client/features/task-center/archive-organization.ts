import {isRecord,type ApiClient} from '../../shared/api.js';
import type {ConfirmAction} from '../../shared/confirmation.js';

export function createOrganizationPanel(root:Document,api:ApiClient,confirm:ConfirmAction,
  bytes:(value:number)=>string, date:(value:number)=>string, toast:(message:string,kind:'success'|'error')=>void) {
  const host=root.querySelector<HTMLElement>('#archiveOrganization');
  let generation=0;
  function render(data:unknown) {
    if (!host) return;
    if (!Array.isArray(data)) throw new Error('整理记录异常');
    const rows = root.createDocumentFragment();
    for(const item of data) {
      if (!isRecord(item) || typeof item.id!=='string' || !/^[a-f0-9]{64}$/.test(item.id)
        || typeof item.folder!=='string' || typeof item.bvid!=='string' || typeof item.phase!=='string'
        || typeof item.files!=='number' || typeof item.bytes!=='number' || typeof item.due!=='number'
        || typeof item.selected!=='boolean' || typeof item.note!=='string') throw new Error('整理记录异常');
      const id=item.id, bvid=item.bvid, folder=item.folder;
      const row=root.createElement('div'), copy=root.createElement('div');
      row.className='organization-row';
      const name=root.createElement('strong'), note=root.createElement('p');
      name.textContent=folder+' · '+bvid+' · '+item.files+' 个文件 · '+bytes(item.bytes).replace(' ','\u00a0');
      const status=item.phase==='grace'?'待清理候选副本，最早 '+date(item.due)
        :item.phase==='empty'?'空目录待复核，最早 '+date(item.due)
        :item.phase==='copying'?'正在整理或等待恢复，播放仍使用原路径'
        :item.selected?'当前使用候选目录':'已保留原归档';
      note.textContent=status+(item.note?'。'+item.note:'');
      copy.append(name,note);
      row.append(copy);
      function action(label:string,key:string,detail:string) {
        const button=root.createElement('button');
        button.className='workspace-button';
        button.type='button';button.textContent=label;
        button.addEventListener('click',async()=>{
          const token=generation;
          if (!await confirm({title:label,message:folder+' · '+bvid,detail,trigger:button,
            confirmText:label,danger:key==='discard',requiredText:key==='discard'?bvid:undefined}) || token!==generation) return;
          button.disabled=true;
          try {
            const result=await api.request('/api/archive-organization/'+id,{method:'POST',body:JSON.stringify({action:key,confirmation:key==='discard'?bvid:undefined}),
              headers:{'Content-Type':'application/json'}});
            if (token===generation) {render(result);toast('归档整理状态已更新','success');}
          } catch { if (token===generation) void refresh(); }
          finally {button.disabled=false;}
        });
        row.append(button);
      }
      if (item.phase==='grace') action('保留副本','cancel','停止本次自动清理，网盘上的副本将继续保留。');
      else if (item.phase!=='empty') {
        action(item.phase==='copying'?'继续整理':item.selected?'整理到原目录':'核对重复文件','organize',
          '请确认仍连接原网盘。仅复用内容一致的文件，不覆盖已有文件。核验成功后，重复副本保留 10 分钟，复核通过后清理。');
        if (item.phase==='ready' && item.selected) action('另存一组','alternate',
          '在正式目录使用带编号的新文件名，保留原有文件。完整验证后切换播放，候选副本保留 10 分钟后再复核清理。');
        if (item.phase==='ready' && !item.selected) action('放弃候选','discard',
          '内容不同的候选保留 7 天，重复副本保留 10 分钟。到期复核后清理。请先核对原归档和网盘，输入 BV 号确认。');
      }
      rows.append(row);
    }
    const title=root.createElement('summary');
    title.textContent='归档整理 · '+data.length+' 项';
    host.replaceChildren(title,rows);
    host.hidden=!data.length;
  }
  async function refresh(){
    if (!host) return;
    const token=++generation;
    try {
      const data=await api.silent('/api/archive-organization');
      if (token===generation) render(data);
    } catch {
      if(token===generation) toast('归档整理信息读取失败，请重新打开待处理中心。','error');
    }
  }
  return {refresh,close(){generation++;if(host){host.hidden=true;host.replaceChildren();}}};
}
