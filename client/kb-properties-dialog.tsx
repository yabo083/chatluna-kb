import * as React from 'react'
import {
  Alert,
  AlertDescription,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldLabel,
  Input,
  Textarea
} from '@chatluna/ui-kit'
import { apiErrorMessage, toast, useTranslate } from '@chatluna/ui-client/client'
import { createKb, deleteKb, updateKb } from './api.ts'
import type { KbKbStatsView } from './types.ts'

export function KbPropertiesDialog({
  mode,
  kb,
  devMode,
  onClose,
  onSaved,
  onDeleted
}: {
  mode: 'create' | 'edit'
  kb?: KbKbStatsView
  devMode: boolean
  onClose(): void
  onSaved(kbId: string): void
  onDeleted(): void
}) {
  const t = useTranslate('kb')
  const [name, setName] = React.useState(kb?.name ?? '')
  const [description, setDescription] = React.useState(kb?.description ?? '')
  const [embeddingModel, setEmbeddingModel] = React.useState(kb?.embeddingModel ?? '')
  const [embeddingDim, setEmbeddingDim] = React.useState(
    kb?.embeddingDim === undefined ? '' : String(kb.embeddingDim)
  )
  const [submitting, setSubmitting] = React.useState(false)
  const [deleting, setDeleting] = React.useState(false)
  const [confirmDelete, setConfirmDelete] = React.useState(false)
  const [error, setError] = React.useState<string>()

  const canDeleteEmpty = mode === 'edit' && kb !== undefined && kb.totalDocuments === 0
  const busy = submitting || deleting

  const submit = (event: React.FormEvent) => {
    event.preventDefault()
    if (busy) return
    const nameValue = name.trim()
    if (nameValue === '') {
      setError(t('kbProps.nameRequired'))
      return
    }
    let dimValue: number | undefined
    if (devMode && embeddingDim.trim() !== '') {
      const parsed = Number(embeddingDim.trim())
      if (!Number.isInteger(parsed) || parsed <= 0) {
        setError(t('kbProps.invalidDim'))
        return
      }
      dimValue = parsed
    }
    const descriptionValue = description.trim()
    const modelValue = embeddingModel.trim()
    setError(undefined)
    setSubmitting(true)
    const payload = {
      name: nameValue,
      description: descriptionValue,
      ...(devMode ? { embeddingModel: modelValue } : {}),
      ...(dimValue === undefined ? {} : { embeddingDim: dimValue })
    }
    const job = mode === 'create'
      ? createKb(payload)
      : updateKb(kb?.kbId ?? '', payload)
    job
      .then((saved) => {
        toast.success(mode === 'create' ? t('kbProps.created') : t('kbProps.updated'))
        onSaved(saved.id)
        onClose()
      })
      .catch((reason: unknown) => {
        const message = apiErrorMessage(reason)
        setError(message)
        toast.error(message)
      })
      .finally(() => setSubmitting(false))
  }

  const runDelete = () => {
    if (kb === undefined || busy) return
    setDeleting(true)
    setError(undefined)
    deleteKb(kb.kbId)
      .then(() => {
        toast.success(t('kbProps.deleted'))
        onDeleted()
        onClose()
      })
      .catch((reason: unknown) => {
        const message = apiErrorMessage(reason)
        setError(message)
        toast.error(message)
      })
      .finally(() => setDeleting(false))
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose()
      }}
    >
      <DialogContent className="max-h-[88dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {mode === 'create' ? t('kbProps.createTitle') : t('kbProps.editTitle')}
          </DialogTitle>
          <DialogDescription>
            {mode === 'create' ? t('kbProps.createHint') : t('kbProps.editHint')}
          </DialogDescription>
        </DialogHeader>
        <form className="flex flex-col gap-4" onSubmit={submit}>
          <Field>
            <FieldLabel htmlFor="kb-props-name">{t('kbProps.name')}</FieldLabel>
            <Input
              id="kb-props-name"
              value={name}
              onChange={(event: React.ChangeEvent<HTMLInputElement>) => setName(event.target.value)}
              placeholder={t('kbProps.namePlaceholder')}
              maxLength={200}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="kb-props-desc">{t('kbProps.description')}</FieldLabel>
            <Textarea
              id="kb-props-desc"
              className="min-h-24"
              value={description}
              onChange={(event: React.ChangeEvent<HTMLTextAreaElement>) => setDescription(event.target.value)}
              placeholder={t('kbProps.descriptionPlaceholder')}
              maxLength={4000}
            />
          </Field>
          {devMode && (
            <div className="grid gap-3 sm:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="kb-props-model">{t('kbProps.embeddingModel')}</FieldLabel>
                <Input
                  id="kb-props-model"
                  value={embeddingModel}
                  onChange={(event: React.ChangeEvent<HTMLInputElement>) => setEmbeddingModel(event.target.value)}
                  placeholder={t('kbProps.embeddingModelPlaceholder')}
                  maxLength={512}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="kb-props-dim">{t('kbProps.embeddingDim')}</FieldLabel>
                <Input
                  id="kb-props-dim"
                  type="number"
                  min={1}
                  value={embeddingDim}
                  onChange={(event: React.ChangeEvent<HTMLInputElement>) => setEmbeddingDim(event.target.value)}
                  placeholder={t('kbProps.embeddingDimPlaceholder')}
                />
              </Field>
            </div>
          )}
          {error !== undefined && (
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}
          {confirmDelete && (
            <Alert variant="destructive">
              <AlertDescription>
                <div className="kb-banner-body">
                  <span>{t('kbProps.deleteConfirm', { name: kb?.name ?? '' })}</span>
                  <div className="kb-inline-actions">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      onClick={() => setConfirmDelete(false)}
                    >
                      {t('actions.cancel')}
                    </Button>
                    <Button
                      type="button"
                      variant="destructive"
                      size="sm"
                      disabled={busy}
                      onClick={runDelete}
                    >
                      {deleting ? t('kbProps.deleting') : t('kbProps.confirmDelete')}
                    </Button>
                  </div>
                </div>
              </AlertDescription>
            </Alert>
          )}
          <DialogFooter className="sm:justify-between">
            <div>
              {canDeleteEmpty && !confirmDelete && (
                <Button
                  type="button"
                  variant="ghost"
                  className="kb-danger-action"
                  disabled={busy}
                  onClick={() => setConfirmDelete(true)}
                >
                  {t('kbProps.delete')}
                </Button>
              )}
            </div>
            <div className="kb-inline-actions">
              <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
                {t('actions.cancel')}
              </Button>
              <Button type="submit" disabled={busy}>
                {submitting
                  ? t('kbProps.saving')
                  : mode === 'create'
                    ? t('kbProps.create')
                    : t('kbProps.save')}
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
