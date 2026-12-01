import { memo } from 'react';
import { GitBranch, AlertCircle, CheckCircle, Users } from 'lucide-react';
import { useCursorPos, type CursorStore } from '../cursorStore';

interface StatusBarProps {
    language: string;
    cursor: CursorStore;
    branch: string;
    connectedUsers: number;
}

// Only this part re-renders as the cursor moves
function CursorPosition({ cursor }: { cursor: CursorStore }) {
    const { line, column } = useCursorPos(cursor);
    return (
        <span className="status-item">
            Ln {line}, Col {column}
        </span>
    );
}

function StatusBar({ language, cursor, branch, connectedUsers }: StatusBarProps) {
    return (
        <footer className="status-bar" aria-label="Status bar">
            <div className="status-bar-left">
                <span className="status-item">
                    <GitBranch size={14} />
                    {branch}
                </span>
                <span className="status-item">
                    <CheckCircle size={14} />
                    0 errors
                </span>
                <span className="status-item">
                    <AlertCircle size={14} />
                    0 warnings
                </span>
            </div>
            <div className="status-bar-right">
                <span className="status-item">
                    <Users size={14} />
                    {connectedUsers} online
                </span>
                <CursorPosition cursor={cursor} />
                <span className="status-item">{language || 'Plain Text'}</span>
                <span className="status-item">UTF-8</span>
            </div>
        </footer>
    );
}

export default memo(StatusBar);
