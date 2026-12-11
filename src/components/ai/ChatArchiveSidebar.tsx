import React, { useMemo, useState } from 'react';
import { MessageSquare, Search, SquarePen, Trash2, X } from 'lucide-react';
import { ArchivedConversation } from './chatArchive';
import { useLanguage } from '../../i18n/LanguageContext';

interface ChatArchiveSidebarProps {
  isOpen: boolean;
  conversations: ArchivedConversation[];
  activeId: string | null;
  onSelect: (id: string) => void;
  onNewChat: () => void;
  onDelete: (id: string) => void;
  onClose: () => void;
}

export const ChatArchiveSidebar: React.FC<ChatArchiveSidebarProps> = ({
  isOpen,
  conversations,
  activeId,
  onSelect,
  onNewChat,
  onDelete,
  onClose,
}) => {
  const { t } = useLanguage();
  const [query, setQuery] = useState('');

  const nonEmptyConversations = useMemo(() => {
    const q = query.trim().toLowerCase();
    return [...conversations]
      .filter((c) => c.messages.length > 0)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .filter((c) => {
        if (!q) return true;
        if (c.title.toLowerCase().includes(q)) return true;
        return c.messages.some((m) => m.text.toLowerCase().includes(q));
      });
  }, [conversations, query]);

  const { todayList, earlierList } = useMemo(() => {
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const todayTs = startOfToday.getTime();
    const today: ArchivedConversation[] = [];
    const earlier: ArchivedConversation[] = [];
    for (const c of nonEmptyConversations) {
      if (c.updatedAt >= todayTs) today.push(c);
      else earlier.push(c);
    }
    return { todayList: today, earlierList: earlier };
  }, [nonEmptyConversations]);

  if (!isOpen) return null;

  const renderGroup = (label: string, items: ArchivedConversation[]) => {
    if (items.length === 0) return null;
    return (
      <div className="space-y-1">
        <div className="px-2.5 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
          {label}
        </div>
        {items.map((conv) => {
          const isCurrent = conv.id === activeId;
          const displayTitle = conv.title || t.agent.newChatTitle;
          const msgCount = conv.messages.length;
          return (
            <div
              key={conv.id}
              className={`group flex items-center gap-1.5 rounded-xl px-2.5 py-2 transition-colors border ${
                isCurrent
                  ? 'bg-red-600/15 border-red-500/35 text-white'
                  : 'bg-transparent border-transparent hover:bg-white/[0.06] text-slate-200'
              }`}
            >
              <button
                type="button"
                onClick={() => {
                  onSelect(conv.id);
                  onClose();
                }}
                className="flex-1 min-w-0 text-left flex items-center gap-2.5 min-h-[36px]"
              >
                <MessageSquare
                  className={`w-3.5 h-3.5 shrink-0 ${
                    isCurrent ? 'text-red-400' : 'text-slate-400 group-hover:text-slate-200'
                  }`}
                />
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium truncate">{displayTitle}</div>
                  <div className="text-[10px] text-slate-400 truncate">
                    {msgCount} {msgCount === 1 ? 'msg' : 'msgs'}
                    {conv.sessionId ? ' · ORM' : ''}
                  </div>
                </div>
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onDelete(conv.id);
                }}
                aria-label={t.agent.archiveDelete}
                title={t.agent.archiveDelete}
                className="p-1.5 rounded-lg text-slate-500 hover:text-red-400 hover:bg-red-500/10 transition-colors shrink-0 min-w-[32px] min-h-[32px] flex items-center justify-center"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </div>
          );
        })}
      </div>
    );
  };

  return (
    <div className="absolute inset-0 z-40 flex">
      {/* Backdrop */}
      <button
        type="button"
        aria-label={t.agent.archiveClose}
        onClick={onClose}
        className="absolute inset-0 bg-black/60 backdrop-blur-[2px] transition-opacity"
      />

      {/* Sliding left sidebar panel */}
      <aside
        aria-label={t.agent.archiveTitle}
        className="relative z-10 w-[280px] max-w-[85%] h-full bg-[#0B0B0D]/95 backdrop-blur-xl border-r border-white/10 flex flex-col shadow-2xl orm-archive-drawer"
      >
        <div className="pwa-header-safe flex items-center justify-between gap-2 px-3.5 py-3 border-b border-white/10 shrink-0">
          <div className="text-xs font-semibold text-white tracking-tight truncate">
            {t.agent.archiveTitle}
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => {
                onNewChat();
                onClose();
              }}
              aria-label={t.agent.resetLabel}
              title={t.agent.resetLabel}
              className="w-8 h-8 rounded-lg text-slate-300 hover:text-white hover:bg-white/10 flex items-center justify-center transition-colors"
            >
              <SquarePen className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label={t.agent.archiveClose}
              title={t.agent.archiveClose}
              className="w-8 h-8 rounded-lg text-slate-400 hover:text-white hover:bg-white/10 flex items-center justify-center transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Search archive */}
        <div className="px-3 py-2.5 border-b border-white/[0.06] shrink-0">
          <div className="relative flex items-center">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 pointer-events-none" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t.agent.archiveSearchPlaceholder}
              aria-label={t.agent.archiveSearchPlaceholder}
              className="w-full rounded-xl bg-white/[0.06] border border-white/10 pl-8 pr-2.5 py-1.5 text-xs text-white placeholder:text-slate-400 focus:outline-none focus:ring-1 focus:ring-red-500/60"
            />
          </div>
        </div>

        {/* Conversation list */}
        <div className="flex-1 min-h-0 overflow-y-auto px-2 py-2 space-y-2 overscroll-contain">
          {nonEmptyConversations.length === 0 ? (
            <div className="px-3 py-8 text-center text-xs text-slate-400 leading-relaxed">
              {query.trim() ? t.agent.archiveNoMatch : t.agent.archiveEmpty}
            </div>
          ) : (
            <>
              {renderGroup(t.agent.archiveToday, todayList)}
              {renderGroup(t.agent.archiveEarlier, earlierList)}
            </>
          )}
        </div>
      </aside>
    </div>
  );
};
