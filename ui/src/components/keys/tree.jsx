import * as React from 'react';
import { SimpleTreeView } from '@mui/x-tree-view/SimpleTreeView';
import FolderIcon from '@mui/icons-material/Folder';
import { TreeItem as MuiTreeItem } from '@mui/x-tree-view/TreeItem';
import FolderOpenIcon from '@mui/icons-material/FolderOpen';
import Menu from '@mui/material/Menu';
import MenuItem from '@mui/material/MenuItem';
import ListItemText from '@mui/material/ListItemText';
import ListItemIcon from '@mui/material/ListItemIcon';
import CreateNewFolderIcon from '@mui/icons-material/CreateNewFolder';
import DeleteIcon from '@mui/icons-material/Delete';
import RefreshIcon from '@mui/icons-material/Refresh';
import AddIcon from '@mui/icons-material/Add';
import CircularProgress from '@mui/material/CircularProgress';
import Box from '@mui/material/Box';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import ConfirmationDialog from '../dialogs/confirmationDialog';
import NewDirectoryDialog from '../dialogs/newDirectoryDialog';
import NewFileDialog from '../dialogs/newFileDialog';
import ArticleIcon from '@mui/icons-material/Article';
import ContentCopyIcon from '@mui/icons-material/ContentCopy';
import DuplicateFolderDialog from './duplicateFolderDialog';
import { useReadOnly } from '../../readOnly';

// MUI uses DOM IDs inside attribute selectors. Raw etcd paths (including tabs,
// newlines, quotes and backslashes) must never become those IDs. Keep itemId
// unchanged for tree state; a separate opaque ID also covers placeholder items.
function TreeItem(props) {
  const id = React.useId();
  const safeID = Array.from(id, (character) => {
    return character.codePointAt(0).toString(16);
  }).join('-');

  return <MuiTreeItem {...props} id={`key-tree-${safeID}`} />;
}

export default function FSNavigator(props) {
  const readOnly = useReadOnly();

  const [contextMenu, setContextMenu] = React.useState(null);
  const [deleteConfirmationDialogOpen, setdeleteConfirmationDialogOpen] = React.useState(false);
  const [contextMenuSelectedNode, setContextMenuSelectedNode] = React.useState(null);
  const [newDirectoryDialogOpen, setnewDirectoryDialogOpen] = React.useState(false);
  const [newFileDialogOpen, setnewFileDialogOpen] = React.useState(false);
  const [duplicateSource, setDuplicateSource] = React.useState(null);
  const [expansion, setExpansion] = React.useState({ version: props.resetVersion, ids: ['1'] });
  const expanded = expansion.version === props.resetVersion ? expansion.ids : ['1'];
  const [childLimits, setChildLimits] = React.useState({});
  const expandedIDs = new Set(expanded);
  const visibleNodes = new Map();

  const handleContextMenu = (event, node) => {
    event.preventDefault();
    event.stopPropagation();

    setContextMenu(
      contextMenu === null
        ? {
            mouseX: event.clientX - 2,
            mouseY: event.clientY - 4,
          }
        : // repeated contextmenu when it is already open closes it with Chrome 84 on Ubuntu
          // Other native context menus might behave different.
          // With this behavior we prevent contextmenu from the backdrop to re-locale existing context menus.
          null,
    );

    setContextMenuSelectedNode(node);
  };

  const handleClose = () => {
    setContextMenu(null);
  };

  const handleAction = (action) => {
    handleClose();

    switch (action) {
      case 'refresh':
        props.fetchKeys();
        break;
      case 'newfile':
        setnewFileDialogOpen(true);
        break;
      case 'delete':
        setdeleteConfirmationDialogOpen(true);
        break;
      case 'newdir':
        setnewDirectoryDialogOpen(true);
        break;
      case 'duplicate':
        setDuplicateSource(`${contextMenuSelectedNode.abspath}/`);
        break;
      default:
        break;
    }
  };

  const renderChildren = (nodes) => {
    const remote = props.loadDirectory && nodes.type === 'directory' && !nodes.isVirtual;
    const state = nodes.folderState ?? {};

    if (!nodes.children?.length && (!remote || (state.loaded && !state.hasMore && !state.error))) {
      return null;
    }

    if (!expandedIDs.has(nodes.id.toString())) {
      // Preserve the expansion affordance without mounting hidden descendants.
      return <TreeItem itemId={`unloaded:${nodes.id}`} label="Expand to show children" disabled />;
    }

    const children = (nodes.children ?? []).toSorted((left, right) => {
      return Number(right.type === 'directory') - Number(left.type === 'directory');
    });
    const limit = remote && !state.subtree ? children.length : (childLimits[nodes.id] ?? 100);

    return (
      <>
        {children.slice(0, limit).map((node) => {
          return renderTree(node);
        })}
        {state.loading && (
          <TreeItem
            itemId={`loading:${nodes.id}`}
            disabled
            label={
              <Box sx={{ display: 'flex', gap: 1, alignItems: 'center' }}>
                <CircularProgress size={16} aria-label={`Loading ${nodes.name}`} />
                {state.subtree && `Loading project keys… ${state.items?.length ?? 0} loaded`}
              </Box>
            }
          />
        )}
        {state.error && (
          <TreeItem
            itemId={`error:${nodes.id}`}
            label={
              <Alert severity="error">
                {state.error}
                <Button
                  onClick={(event) => {
                    event.stopPropagation();
                    props.loadDirectory(nodes, Boolean(state.loaded && state.nextCursor));
                  }}
                >
                  Retry folder
                </Button>
              </Alert>
            }
          />
        )}
        {remote && state.hasMore && !state.error && (
          <TreeItem
            itemId={`next:${nodes.id}`}
            label={
              <Button
                disabled={state.loading}
                onClick={(event) => {
                  event.stopPropagation();
                  props.loadDirectory(nodes, true);
                }}
              >
                Load more in {nodes.name}
              </Button>
            }
          />
        )}
        {state.subtree && state.hasMore && !state.loading && !state.error && (
          <TreeItem
            itemId={`partial:${nodes.id}`}
            disabled
            label="Partial project subtree — load more keys above (10,000 per batch)."
          />
        )}
        {state.partial && (
          <TreeItem
            itemId={`partial:${nodes.id}`}
            disabled
            label="Project subtree incomplete — load more from the project folder."
          />
        )}
        {children.length > limit && (
          <TreeItem
            itemId={`more:${nodes.id}`}
            label={
              <Button
                size="small"
                onClick={(event) => {
                  event.stopPropagation();

                  setChildLimits((limits) => {
                    return { ...limits, [nodes.id]: limit + 100 };
                  });
                }}
              >
                Show more in {nodes.name} ({limit} of {children.length} entries)
              </Button>
            }
          />
        )}
      </>
    );
  };

  const renderTree = (nodes) => {
    visibleNodes.set(nodes.id.toString(), nodes);

    return (
      <TreeItem
        key={nodes.id}
        itemId={nodes.id.toString()}
        label={nodes.name}
        type={nodes.type}
        data-index={nodes.abspath}
        data-is-virtual={nodes.isVirtual}
        onClick={(event) => {
          event.stopPropagation();

          if (nodes.type === 'file' && !nodes.isVirtual) {
            props.onKeyClick(nodes.abspath);
          }
        }}
        onContextMenu={(event) => {
          return handleContextMenu(event, nodes);
        }}
        onKeyDown={(event) => {
          if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
            const position = event.currentTarget.getBoundingClientRect();

            event.preventDefault();
            event.stopPropagation();
            setContextMenu({ mouseX: position.left + 24, mouseY: position.top + 24 });
            setContextMenuSelectedNode(nodes);
          } else if (event.key === 'Enter' && nodes.type === 'file' && !nodes.isVirtual) {
            event.preventDefault();
            event.stopPropagation();
            props.onKeyClick(nodes.abspath);
          }
        }}
      >
        {renderChildren(nodes)}
      </TreeItem>
    );
  };

  const onConfirmationDialogCancel = () => {
    setdeleteConfirmationDialogOpen(false);
  };

  const onConfirmationDialogConfirm = () => {
    setdeleteConfirmationDialogOpen(false);
    props.deleteKey(contextMenuSelectedNode);
  };

  const getDeleteDialogContent = () => {
    if (contextMenuSelectedNode === null) {
      return '';
    }

    if (contextMenuSelectedNode.type === 'directory') {
      const prefix = contextMenuSelectedNode.abspath.endsWith('/')
        ? contextMenuSelectedNode.abspath
        : `${contextMenuSelectedNode.abspath}/`;

      return `Delete ALL keys with raw prefix ${JSON.stringify(prefix)}? This includes keys not shown on this page.`;
    }

    return 'Do you really want to delete key ' + contextMenuSelectedNode.abspath + ' ?';
  };

  const newDirectoryDialogSubmit = (name) => {
    setnewDirectoryDialogOpen(false);
    props.createDirectory(contextMenuSelectedNode.abspath + '/' + name);
  };

  const newDirectoryDialogClose = () => {
    setnewDirectoryDialogOpen(false);
  };

  const newFileDialogSubmit = (name) => {
    setnewFileDialogOpen(false);
    props.createFile(contextMenuSelectedNode.abspath + '/' + name);
  };

  const newFileDialogClose = () => {
    setnewFileDialogOpen(false);
  };

  return (
    <div>
      {props.error && (
        <Alert severity="error" sx={{ mb: 2 }}>
          {props.error}
          <Button size="small" onClick={props.fetchKeys} sx={{ ml: 2 }}>
            Retry
          </Button>
        </Alert>
      )}

      {props.loading ? (
        <Box
          sx={{ display: 'flex', justifyContent: 'center', alignItems: 'center', minHeight: 120 }}
        >
          <CircularProgress size={40} />
        </Box>
      ) : (
        <SimpleTreeView
          aria-label="Key folders"
          expandedItems={expanded}
          onExpandedItemsChange={(_event, ids) => {
            return setExpansion({ version: props.resetVersion, ids });
          }}
          onItemExpansionToggle={(_event, id, open) => {
            const node = visibleNodes.get(id);

            if (node) {
              if (open) {
                props.loadDirectory?.(node);
              } else {
                props.cancelDirectory?.(node);
              }
            }
          }}
          slots={{ collapseIcon: FolderOpenIcon, expandIcon: FolderIcon, endIcon: ArticleIcon }}
          sx={{ minWidth: 0 }}
        >
          {renderTree(props.keys)}
        </SimpleTreeView>
      )}
      <Menu
        open={contextMenu !== null}
        onClose={handleClose}
        anchorReference="anchorPosition"
        anchorPosition={
          contextMenu !== null ? { top: contextMenu.mouseY, left: contextMenu.mouseX } : undefined
        }
      >
        <MenuItem
          onClick={() => {
            return handleAction('newfile');
          }}
          data-id="newfile"
          disabled={
            readOnly ||
            (contextMenuSelectedNode !== null && contextMenuSelectedNode.type === 'file')
          }
        >
          <ListItemIcon>
            <AddIcon fontSize="small" />
          </ListItemIcon>
          <ListItemText>New File</ListItemText>
        </MenuItem>
        <MenuItem
          onClick={() => {
            return handleAction('newdir');
          }}
          data-id="newdir"
          disabled={
            readOnly ||
            (contextMenuSelectedNode !== null && contextMenuSelectedNode.type === 'file')
          }
        >
          <ListItemIcon>
            <CreateNewFolderIcon fontSize="small" />
          </ListItemIcon>
          <ListItemText>New Directory</ListItemText>
        </MenuItem>
        <MenuItem
          onClick={() => {
            return handleAction('duplicate');
          }}
          disabled={
            readOnly ||
            contextMenuSelectedNode?.type !== 'directory' ||
            !contextMenuSelectedNode?.abspath ||
            contextMenuSelectedNode?.isVirtual
          }
        >
          <ListItemIcon>
            <ContentCopyIcon fontSize="small" />
          </ListItemIcon>
          <ListItemText>Duplicate folder…</ListItemText>
        </MenuItem>
        <MenuItem
          onClick={() => {
            return handleAction('delete');
          }}
          data-id="delete"
          disabled={readOnly || !contextMenuSelectedNode?.abspath}
        >
          <ListItemIcon>
            <DeleteIcon fontSize="small" />
          </ListItemIcon>
          <ListItemText>Delete</ListItemText>
        </MenuItem>
        <MenuItem
          onClick={() => {
            return handleAction('refresh');
          }}
          data-id="refresh"
        >
          <ListItemIcon>
            <RefreshIcon fontSize="small" />
          </ListItemIcon>
          <ListItemText>Refresh</ListItemText>
        </MenuItem>
      </Menu>

      <ConfirmationDialog
        open={deleteConfirmationDialogOpen}
        onCancel={onConfirmationDialogCancel}
        onConfirm={onConfirmationDialogConfirm}
        title={'Delete Key?'}
        content={getDeleteDialogContent()}
      />

      <NewDirectoryDialog
        prefix={`${contextMenuSelectedNode?.abspath ?? ''}/`}
        open={newDirectoryDialogOpen}
        handleSubmit={newDirectoryDialogSubmit}
        handleClose={newDirectoryDialogClose}
      />

      <NewFileDialog
        prefix={`${contextMenuSelectedNode?.abspath ?? ''}/`}
        open={newFileDialogOpen}
        handleSubmit={newFileDialogSubmit}
        handleClose={newFileDialogClose}
      />
      {duplicateSource !== null && (
        <DuplicateFolderDialog
          key={duplicateSource}
          source={duplicateSource}
          onClose={() => {
            return setDuplicateSource(null);
          }}
          onCopied={props.fetchKeys}
        />
      )}
    </div>
  );
}
