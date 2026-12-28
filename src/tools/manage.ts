import { Schema } from '@chatluna/schema'
import { defineTool } from '@chatluna/tool'
import { canDelete, denied, InvalidArgumentError } from '../infra/policy/acl.ts'
import { normalizeSpec } from '../infra/policy/scope.ts'
import {
  authorizedDoc,
  jobManageable,
  manageTarget,
  prefixName,
  requiredString,
  scopeOf,
  type KbToolsDeps
} from './shared.ts'

const manageArgs = Schema.object({
  action: Schema.union([
    Schema.const('delete_doc').description('delete one document and its vectors/blobs'),
    Schema.const('reparse').description('re-parse one document and rebuild its index'),
    Schema.const('transcribe').description('start a background transcription job for one document or a knowledge base and return {jobId} (level 4)'),
    Schema.const('rebuild_index').description('start a background BM25 + vectors rebuild job for a knowledge base and return {jobId} (level 4)'),
    Schema.const('rebuild_vectors').description('start a background vectors rebuild job for a knowledge base and return {jobId} (level 4)'),
    Schema.const('job_status').description('inspect one background job by job_id or list manageable jobs (level 4)'),
    Schema.const('create_kb').description('create a knowledge base (level 4 + wildcard manage)'),
    Schema.const('update_kb').description('update knowledge base name/description/embedding settings')
  ])
    .required()
    .description('Which management operation to run.'),
  kb_id: Schema.string().description('Knowledge base id or name; job_status: optional manageable knowledge base filter.'),
  doc_id: Schema.string().description('Document id for delete_doc/reparse/transcribe.'),
  job_id: Schema.string().description('job_status: inspect one job by id; omit to list manageable jobs.'),
  force: Schema.boolean().description('transcribe: force re-transcription even when status is not pending_transcribe.'),
  name: Schema.string().description('create_kb/update_kb: knowledge base name.'),
  description: Schema.string().description('create_kb/update_kb: knowledge base description.'),
  embedding_model: Schema.string().description('create_kb/update_kb: embedding model.'),
  embedding_dim: Schema.natural().description('create_kb/update_kb: embedding dimension.')
})


export function buildManageTool(deps: KbToolsDeps) {
  const { ctx, service, config } = deps
  const prefix = config.toolPrefix

  const manageTool = defineTool({
      name: prefixName(prefix, 'manage'),
      description:
        'Maintenance on knowledge bases the caller may manage (permission level 4). action=delete_doc removes a document (irreversible; group chats refused; confirm the title with the user first); action=reparse rebuilds one document index; action=transcribe starts a background transcription job for one document (doc_id) or a knowledge base (kb_id), with optional force, and returns {jobId}; action=rebuild_index starts a background index rebuild and returns {jobId}; action=rebuild_vectors starts a background vector rebuild and returns {jobId}; action=job_status inspects a job by job_id or lists manageable jobs (optional kb_id filter); action=update_kb edits name/description/embedding settings; action=create_kb creates a knowledge base and requires wildcard manage permission.',
      locales: {
        zh: {
          description:
            '维护有管理权限的知识库（需要权限等级 4）。delete_doc 删除单份文档（不可恢复；群聊禁止，调用前须与用户确认标题）；reparse 重建单份文档索引；transcribe 为单份文档（doc_id）或整个知识库（kb_id）启动后台转写任务，可选 force，返回 {jobId}；rebuild_index 启动后台索引重建并返回 {jobId}；rebuild_vectors 启动后台向量重建并返回 {jobId}；job_status 按 job_id 查询单个任务或列出可管理知识库的任务（可用 kb_id 过滤）；update_kb 修改名称/描述/嵌入设置；create_kb 新建知识库，需要通配管理权限。'
        }
      },
      args: manageArgs,
      traits: { effect: 'write', deferred: true },
      async run(input, call) {
        const scope = await scopeOf(ctx, config, call)
        if (scope.level < 4) {
          throw denied(`${String(input.action)} requires permission level 4`)
        }
        switch (input.action) {
          case 'delete_doc': {
            if (!canDelete(scope.isDirect)) throw denied('delete is not allowed in group chats')
            const doc = await authorizedDoc(service, scope.manageableKbs, input.doc_id, 'delete_doc')
            return service.deleteDoc(doc.id)
          }
          case 'reparse': {
            const doc = await authorizedDoc(service, scope.manageableKbs, input.doc_id, 'reparse')
            const updated = await service.reparseDoc(doc.id)
            if (updated === undefined) throw denied('document not accessible')
            return { ok: true, doc: service.docListView(updated) }
          }
          case 'transcribe': {
            const force = input.force === true
            const docIdInput = typeof input.doc_id === 'string' ? input.doc_id.trim() : ''
            if (docIdInput !== '') {
              const doc = await authorizedDoc(service, scope.manageableKbs, docIdInput, 'transcribe')
              return service.startTranscribeJob({ docId: doc.id, force })
            }
            const kbId = await manageTarget(service, scope, input.kb_id, 'transcribe')
            return service.startTranscribeJob({ kbId, force })
          }
          case 'rebuild_index': {
            const kbId = await manageTarget(service, scope, input.kb_id, 'rebuild_index')
            return service.startRebuildIndexJob(kbId)
          }
          case 'rebuild_vectors': {
            const kbId = await manageTarget(service, scope, input.kb_id, 'rebuild_vectors')
            return service.startRebuildVectorsJob(kbId)
          }
          case 'job_status': {
            const jobIdInput = typeof input.job_id === 'string' ? input.job_id.trim() : ''
            if (jobIdInput !== '') {
              const job = service.getJob(jobIdInput)
              if (job === undefined || !jobManageable(service, scope, job)) throw denied('job not accessible')
              return { job }
            }
            const kbInput = typeof input.kb_id === 'string' ? input.kb_id.trim() : ''
            let filter: { kbId: string } | undefined
            if (kbInput !== '') {
              const kbId = await manageTarget(service, scope, kbInput, 'job_status')
              filter = { kbId }
            }
            const jobs = service.listJobs(filter).filter((job) => jobManageable(service, scope, job))
            return { jobs }
          }
          case 'update_kb': {
            const kbId = await manageTarget(service, scope, input.kb_id, 'update_kb')
            const name = typeof input.name === 'string' ? input.name : undefined
            const description = typeof input.description === 'string' ? input.description : undefined
            const embeddingModel = typeof input.embedding_model === 'string' ? input.embedding_model : undefined
            const embeddingDim = typeof input.embedding_dim === 'number' ? input.embedding_dim : undefined
            return service.updateKb(kbId, {
              ...(name === undefined ? {} : { name }),
              ...(description === undefined ? {} : { description }),
              ...(embeddingModel === undefined ? {} : { embeddingModel }),
              ...(embeddingDim === undefined ? {} : { embeddingDim })
            })
          }
          case 'create_kb': {
            if (!normalizeSpec(scope.manageableKbs).includes('*')) {
              throw denied('create_kb requires wildcard manage permission')
            }
            const name = requiredString('create_kb', input.name, 'name')
            const description = typeof input.description === 'string' ? input.description : undefined
            const embeddingModel = typeof input.embedding_model === 'string' ? input.embedding_model : undefined
            const embeddingDim = typeof input.embedding_dim === 'number' ? input.embedding_dim : undefined
            return service.createKb({
              name,
              ...(description === undefined ? {} : { description }),
              ...(embeddingModel === undefined ? {} : { embeddingModel }),
              ...(embeddingDim === undefined ? {} : { embeddingDim })
            })
          }
          default:
            throw new InvalidArgumentError(`unknown action: ${String(input.action)}`)
        }
      }
    })


  return manageTool
}
