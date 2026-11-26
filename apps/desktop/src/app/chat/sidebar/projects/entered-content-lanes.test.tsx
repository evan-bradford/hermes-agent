import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { SidebarProvider } from '@/components/ui/sidebar'
import type { HermesGitWorktree } from '@/global'
import { $projects, $projectTree } from '@/store/projects'
import { makeCwdSession } from '@/test/session-info'
import type { ProjectInfo } from '@/types/hermes'

import { EnteredProjectContent } from './entered-content'
import type { SidebarProjectTree } from './workspace-groups'

const project = (id: string, folders: string[]): ProjectInfo => ({
  archived: false,
  board_slug: null,
  color: null,
  created_at: 1,
  description: null,
  folders: folders.map((path, i) => ({ added_at: 1, is_primary: i === 0, label: null, path })),
  icon: null,
  id,
  name: id,
  primary_path: folders[0] ?? null,
  slug: id
})

const worktree = (path: string, isMain = false): HermesGitWorktree => ({
  branch: path.split('/').pop() ?? null,
  detached: false,
  isMain,
  locked: false,
  path
})

// Two departments over one repo, each anchored on its own lane, plus the catch-all on the root.
const projects = [
  project('p_root', ['/repo']),
  project('p_marketing', ['/repo/.worktrees/dept-marketing']),
  project('p_legal', ['/repo/.worktrees/paper'])
]

const marketingChat = makeCwdSession('/repo/.worktrees/dept-marketing', { git_repo_root: '/repo' })
const legalChat = makeCwdSession('/repo/.worktrees/paper', { git_repo_root: '/repo' })
const rootChat = makeCwdSession('/repo', { git_repo_root: '/repo' })

const node = (id: string, sessionIds: string[], groups: SidebarProjectTree['repos'][number]['groups']) =>
  ({
    id,
    isAuto: false,
    label: id,
    path: '/repo',
    repos: [{ groups, id: '/repo', label: 'repo', path: '/repo', sessionCount: sessionIds.length }],
    sessionCount: sessionIds.length,
    sessionIds
  }) as SidebarProjectTree

const marketingLane = {
  id: '/repo/.worktrees/dept-marketing',
  isMain: false,
  label: 'dept-marketing',
  path: '/repo/.worktrees/dept-marketing',
  sessions: [marketingChat]
}

afterEach(() => {
  cleanup()
  $projects.set([])
  $projectTree.set([])
})

describe('an entered project over a shared repo', () => {
  it("draws only its own lanes, not the lanes of another project's recent chats", () => {
    const marketing = node('p_marketing', [marketingChat.id], [marketingLane])

    $projects.set(projects)
    $projectTree.set([node('p_root', [rootChat.id], []), marketing, node('p_legal', [legalChat.id], [])])

    render(
      <SidebarProvider>
        <EnteredProjectContent
          liveSessions={[marketingChat, legalChat, rootChat]}
          project={marketing}
          renderRows={() => null}
          repoWorktrees={{
            '/repo': [
              worktree('/repo', true),
              worktree('/repo/.worktrees/dept-marketing'),
              worktree('/repo/.worktrees/paper')
            ]
          }}
        />
      </SidebarProvider>
    )

    expect(screen.getByTitle(/dept-marketing/)).toBeTruthy()
    expect(screen.queryByTitle(/paper/)).toBeNull()
  })
})
