import { Router } from 'express';
import type { RouteBoundary } from './route-boundary.js';
import type { createArchiveOrganizer } from '../archive-organizer.js';

export function createOrganizationRouter(service: ReturnType<typeof createArchiveOrganizer>, boundary: RouteBoundary) {
  const router = Router();
  router.get('/api/archive-organization',boundary((_req,res)=>{
    res.json({success:true,data:service.list()});
  }));
  router.post('/api/archive-organization/:id',boundary(async (req,res)=>{
    const action:unknown = req.body?.action;
    const id = String(req.params.id);
    if (!/^[a-f0-9]{64}$/.test(id) || (action !== 'organize' && action !== 'alternate' && action !== 'discard' && action !== 'cancel')) {
      res.status(400).json({success:false,message:'整理请求无效'}); return;
    }
    if (action === 'discard' && !service.list().some(row=>row.id===id && !row.selected
      && row.phase==='ready' && row.bvid===req.body?.confirmation)) {
      res.status(409).json({success:false,message:'请重新核对候选和 BV 号'}); return;
    }
    try {
      await service.run(id,action);
      res.json({success:true,data:service.list()});
    } catch {
      res.status(409).json({success:false,message:'未完成整理，请检查归档状态、存储权限与当前任务后再试。'});
    }
  }));
  return router;
}
