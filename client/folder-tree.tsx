import * as React from 'react'
import {
  Badge,
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
  Button
} from '@chatluna/ui-kit'
import { useTranslate } from '@chatluna/ui-client/client'
import {
  IconChevronDown,
  IconChevronRight,
  IconFolder
} from '@tabler/icons-react'
import { formatInt } from './format.ts'
import type { KbFolderSummaryView } from './types.ts'

export interface FolderTreeNode {
  path: string
  name: string
  directCount: number
  totalCount: number
  children: readonly FolderTreeNode[]
}

export interface FolderCrumb {
  path: string
  name: string
}

interface DraftFolderNode {
  path: string
  name: string
  directCount: number
  /** -1 marks an ancestor synthesized without its own summary row. */
  totalCount: number
  children: Map<string, DraftFolderNode>
}

const EMPTY_PATH = ''

/** Builds a name-sorted tree from the flat folder list; intermediate nodes are synthesized when absent. */
export function buildFolderTree(folders: readonly KbFolderSummaryView[]): readonly FolderTreeNode[] {
  const drafts = new Map<string, DraftFolderNode>()
  const roots: DraftFolderNode[] = []

  const ensure = (path: string): DraftFolderNode => {
    const existing = drafts.get(path)
    if (existing !== undefined) return existing
    const segments = path.split('/')
    const name = segments[segments.length - 1] ?? path
    const node: DraftFolderNode = {
      path,
      name,
      directCount: 0,
      totalCount: -1,
      children: new Map()
    }
    drafts.set(path, node)
    const parentPath = segments.slice(0, -1).join('/')
    if (parentPath === EMPTY_PATH) {
      roots.push(node)
    } else {
      ensure(parentPath).children.set(path, node)
    }
    return node
  }

  for (const folder of folders) {
    const path = folder.path.replace(/^\/+|\/+$/gu, '')
    if (path === EMPTY_PATH) continue
    const node = ensure(path)
    node.directCount = folder.directCount
    node.totalCount = folder.totalCount
  }

  const finalize = (node: DraftFolderNode): FolderTreeNode => {
    const children = [...node.children.values()]
      .map(finalize)
      .sort((left, right) => left.name.localeCompare(right.name))
    const totalCount = node.totalCount >= 0
      ? node.totalCount
      : node.directCount + children.reduce((sum, child) => sum + child.totalCount, 0)
    return {
      path: node.path,
      name: node.name,
      directCount: node.directCount,
      totalCount,
      children
    }
  }

  return roots
    .map(finalize)
    .sort((left, right) => left.name.localeCompare(right.name))
}

/** Splits a folder path into cumulative breadcrumb entries. */
export function folderBreadcrumbs(path: string): readonly FolderCrumb[] {
  const segments = path.replace(/^\/+|\/+$/gu, '').split('/').filter((segment) => segment !== EMPTY_PATH)
  const crumbs: FolderCrumb[] = []
  let current = ''
  for (const segment of segments) {
    current = current === '' ? segment : `${current}/${segment}`
    crumbs.push({ path: current, name: segment })
  }
  return crumbs
}

export function FolderBreadcrumb({
  path,
  onSelect
}: {
  path: string
  onSelect(path: string): void
}) {
  const t = useTranslate('kb')
  const crumbs = React.useMemo(() => folderBreadcrumbs(path), [path])
  if (crumbs.length === 0) return null
  return (
    <Breadcrumb className="kb-folder-breadcrumb kb-workbench-breadcrumb" aria-label={t('folders.breadcrumb')}>
      <BreadcrumbList className="kb-folder-breadcrumb-list">
        {crumbs.map((crumb, index) => {
          const last = index === crumbs.length - 1
          return (
            <React.Fragment key={crumb.path}>
              <BreadcrumbItem>
                {last ? (
                  <BreadcrumbPage className="kb-folder-crumb kb-folder-crumb--current" title={crumb.path}>
                    {crumb.name}
                  </BreadcrumbPage>
                ) : (
                  <BreadcrumbLink
                    className="kb-folder-crumb"
                    title={crumb.path}
                    render={<button type="button" onClick={() => onSelect(crumb.path)} />}
                  >
                    {crumb.name}
                  </BreadcrumbLink>
                )}
              </BreadcrumbItem>
              {!last && <BreadcrumbSeparator />}
            </React.Fragment>
          )
        })}
      </BreadcrumbList>
    </Breadcrumb>
  )
}

function FolderTreeItem({
  node,
  activePath,
  expanded,
  onSelect,
  onToggle
}: {
  node: FolderTreeNode
  activePath: string
  expanded: ReadonlySet<string>
  onSelect(path: string): void
  onToggle(path: string): void
}) {
  const t = useTranslate('kb')
  const hasChildren = node.children.length > 0
  const isExpanded = hasChildren && expanded.has(node.path)
  const active = activePath === node.path
  const toggleLabel = isExpanded ? t('folders.collapse') : t('folders.expand')
  return (
    <li className="kb-folder-item">
      <div className="kb-folder-row">
        {hasChildren ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="kb-folder-toggle"
            aria-expanded={isExpanded}
            aria-label={toggleLabel}
            title={toggleLabel}
            onClick={() => onToggle(node.path)}
          >
            {isExpanded
              ? <IconChevronDown size={13} aria-hidden="true" />
              : <IconChevronRight size={13} aria-hidden="true" />}
          </Button>
        ) : (
          <span className="kb-folder-toggle-spacer" aria-hidden="true" />
        )}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="kb-folder-node"
          aria-current={active ? 'true' : 'false'}
          title={node.path}
          onClick={() => onSelect(node.path)}
        >
          <IconFolder size={14} aria-hidden="true" className="kb-folder-icon" />
          <span className="kb-folder-name">{node.name}</span>
          <Badge variant="secondary" className="kb-folder-count kb-num">
            {formatInt(node.totalCount)}
          </Badge>
        </Button>
      </div>
      {isExpanded && (
        <ul className="kb-folder-tree kb-folder-tree--nested">
          {node.children.map((child) => (
            <FolderTreeItem
              key={child.path}
              node={child}
              activePath={activePath}
              expanded={expanded}
              onSelect={onSelect}
              onToggle={onToggle}
            />
          ))}
        </ul>
      )}
    </li>
  )
}

export function FolderSidebar({
  folders,
  totalDocs,
  activePath,
  onSelect
}: {
  folders: readonly KbFolderSummaryView[]
  totalDocs: number
  activePath: string
  onSelect(path: string): void
}) {
  const t = useTranslate('kb')
  const tree = React.useMemo(() => buildFolderTree(folders), [folders])
  const [expanded, setExpanded] = React.useState<ReadonlySet<string>>(() => new Set())

  React.useEffect(() => {
    const ancestors = folderBreadcrumbs(activePath).slice(0, -1).map((crumb) => crumb.path)
    if (ancestors.length === 0) return
    setExpanded((previous) => {
      if (ancestors.every((path) => previous.has(path))) return previous
      const next = new Set(previous)
      for (const path of ancestors) next.add(path)
      return next
    })
  }, [activePath])

  const toggle = (path: string) => {
    setExpanded((previous) => {
      const next = new Set(previous)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  return (
    <div className="kb-folder-nav">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="kb-folder-all"
        aria-current={activePath === '' ? 'true' : 'false'}
        title={t('folders.all')}
        onClick={() => onSelect('')}
      >
        <IconFolder size={14} aria-hidden="true" className="kb-folder-icon" />
        <span className="kb-folder-name">{t('folders.all')}</span>
        <Badge variant="secondary" className="kb-folder-count kb-num">
          {formatInt(totalDocs)}
        </Badge>
      </Button>
      {tree.length > 0 && (
        <ul className="kb-folder-tree">
          {tree.map((node) => (
            <FolderTreeItem
              key={node.path}
              node={node}
              activePath={activePath}
              expanded={expanded}
              onSelect={onSelect}
              onToggle={toggle}
            />
          ))}
        </ul>
      )}
    </div>
  )
}
