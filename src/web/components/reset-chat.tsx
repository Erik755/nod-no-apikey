import { useState } from 'react';
import { Trash2 } from './icons';
import {
  AlertDialog,
  AlertDialogTrigger,
  Button,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Notice,
} from './ui';
import { Tooltip } from './tooltip';
import { errorMessage } from '../lib/api';

export function ResetChat({ onReset }: { onReset(): Promise<unknown> }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function reset() {
    setBusy(true);
    setError('');
    try {
      await onReset();
      setOpen(false);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <AlertDialog open={open} onOpenChange={(value) => !busy && setOpen(value)}>
      <Tooltip content="Delete conversation">
        <AlertDialogTrigger
          render={
            <Button
              variant="ghost"
              size="icon"
              aria-label="Delete conversation"
              onClick={() => setError('')}
            />
          }
        >
          <Trash2 size={16} />
        </AlertDialogTrigger>
      </Tooltip>
      <DialogContent className="delete-plan-dialog">
        <DialogTitle>Delete conversation?</DialogTitle>
        <DialogDescription>
          Clears all messages and starts a new blank conversation.
          <span>
            Running work stops. Connected accounts, files, schedules, and MCP settings stay.
          </span>
        </DialogDescription>
        {error && <Notice kind="error">{error}</Notice>}
        <div className="delete-plan-actions">
          <Button variant="ghost" disabled={busy} onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button variant="destructive" disabled={busy} onClick={() => void reset()}>
            {busy ? 'Clearing…' : 'Delete conversation'}
          </Button>
        </div>
      </DialogContent>
    </AlertDialog>
  );
}
