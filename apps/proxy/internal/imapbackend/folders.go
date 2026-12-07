package imapbackend

import (
	"sort"
	"strings"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapserver"

	"github.com/flaremail/flaremail/apps/proxy/internal/api"
)

// delim separates folder levels, as in the API.
const delim = '/'

// folderCacheTTL bounds how stale folder counters can be. Mail apps send
// STATUS for many folders in a row; one list call answers all of them.
const folderCacheTTL = 2 * time.Second

type folderCache struct {
	list  []api.Folder
	at    time.Time
	stamp uint64
}

var specialUse = map[string]imap.MailboxAttr{
	api.RoleDrafts:  imap.MailboxAttrDrafts,
	api.RoleSent:    imap.MailboxAttrSent,
	api.RoleArchive: imap.MailboxAttrArchive,
	api.RoleJunk:    imap.MailboxAttrJunk,
	api.RoleTrash:   imap.MailboxAttrTrash,
}

// imapName is the folder's IMAP name: INBOX for the inbox, else its path.
func imapName(f *api.Folder) string {
	if f.Role == api.RoleInbox {
		return "INBOX"
	}
	return f.Name
}

func (s *session) invalidateFolders() { s.folders.list = nil }

// listFolders returns the folders, from a cache at most folderCacheTTL old
// unless fresh is set.
func (s *session) listFolders(fresh bool) ([]api.Folder, error) {
	var stamp uint64
	live := false
	if s.watch != nil {
		live, stamp = s.watch.FoldersStamp()
	}
	if !fresh && s.folders.list != nil && time.Since(s.folders.at) < folderCacheTTL && (!live || stamp == s.folders.stamp) {
		return s.folders.list, nil
	}
	ctx, cancel := s.ctx()
	defer cancel()
	list, err := s.api.ListFolders(ctx)
	if err != nil {
		return nil, s.imapErr(err, "list folders")
	}
	s.folders = folderCache{list: list, at: time.Now(), stamp: stamp}
	return list, nil
}

// findFolder resolves an IMAP folder name. It returns NO [NONEXISTENT] (or
// [TRYCREATE] with tryCreate) when there is no such folder.
func (s *session) findFolder(name string, tryCreate bool) (*api.Folder, error) {
	name = strings.TrimSuffix(name, string(delim))
	for attempt := 0; attempt < 2; attempt++ {
		list, err := s.listFolders(attempt > 0)
		if err != nil {
			return nil, err
		}
		for i := range list {
			f := &list[i]
			if strings.EqualFold(name, "INBOX") && f.Role == api.RoleInbox || f.Role != api.RoleInbox && f.Name == name {
				return f, nil
			}
		}
	}
	if tryCreate {
		return nil, noError(imap.ResponseCodeTryCreate, "No such folder")
	}
	return nil, noError(imap.ResponseCodeNonExistent, "No such folder")
}

func (s *session) List(w *imapserver.ListWriter, ref string, patterns []string, options *imap.ListOptions) error {
	if len(patterns) == 0 {
		// LIST "" "" asks for the hierarchy delimiter.
		return w.WriteList(&imap.ListData{Attrs: []imap.MailboxAttr{imap.MailboxAttrNoSelect}, Delim: delim, Mailbox: ""})
	}
	list, err := s.listFolders(true)
	if err != nil {
		return err
	}
	return writeList(w, list, ref, patterns, options)
}

// writeList writes the LIST (or LSUB) responses for folders that match.
func writeList(w interface{ WriteList(*imap.ListData) error }, list []api.Folder, ref string, patterns []string, options *imap.ListOptions) error {
	folders := append([]api.Folder(nil), list...)
	sort.SliceStable(folders, func(i, j int) bool {
		if (folders[i].Role == api.RoleInbox) != (folders[j].Role == api.RoleInbox) {
			return folders[i].Role == api.RoleInbox
		}
		return folders[i].Name < folders[j].Name
	})
	hasChildren := map[string]bool{}
	subscribedBelow := map[string]bool{}
	for _, f := range folders {
		levels := strings.Split(imapName(&f), string(delim))
		for k := 1; k < len(levels); k++ {
			parent := strings.Join(levels[:k], string(delim))
			hasChildren[parent] = true
			if f.Subscribed {
				subscribedBelow[parent] = true
			}
		}
	}
	for i := range folders {
		f := &folders[i]
		name := imapName(f)
		matched := false
		for _, p := range patterns {
			if imapserver.MatchList(name, delim, ref, p) {
				matched = true
				break
			}
		}
		if !matched {
			continue
		}
		data := &imap.ListData{Delim: delim, Mailbox: name}
		if options.SelectSubscribed && !f.Subscribed {
			if !options.SelectRecursiveMatch || !subscribedBelow[name] {
				continue
			}
			data.ChildInfo = &imap.ListDataChildInfo{Subscribed: true}
		}
		use, isSpecial := specialUse[f.Role]
		if options.SelectSpecialUse && !isSpecial {
			continue
		}
		if hasChildren[name] {
			data.Attrs = append(data.Attrs, imap.MailboxAttrHasChildren)
		} else {
			data.Attrs = append(data.Attrs, imap.MailboxAttrHasNoChildren)
		}
		if isSpecial {
			data.Attrs = append(data.Attrs, use)
		}
		if f.Subscribed && (options.SelectSubscribed || options.ReturnSubscribed) {
			data.Attrs = append(data.Attrs, imap.MailboxAttrSubscribed)
		}
		if options.ReturnStatus != nil {
			data.Status = statusData(f, options.ReturnStatus, nil)
		}
		if err := w.WriteList(data); err != nil {
			return err
		}
	}
	return nil
}

// statusData fills the STATUS items the client asked for.
func statusData(f *api.Folder, options *imap.StatusOptions, deleted *uint32) *imap.StatusData {
	data := &imap.StatusData{Mailbox: imapName(f)}
	if options.NumMessages {
		n := f.Total
		data.NumMessages = &n
	}
	if options.NumRecent {
		zero := uint32(0)
		data.NumRecent = &zero
	}
	if options.UIDNext {
		data.UIDNext = imap.UID(f.UIDNext)
	}
	if options.UIDValidity {
		data.UIDValidity = f.UIDValidity
	}
	if options.NumUnseen {
		n := f.Unseen
		data.NumUnseen = &n
	}
	if options.NumDeleted {
		n := uint32(0)
		if deleted != nil {
			n = *deleted
		}
		data.NumDeleted = &n
	}
	if options.Size {
		n := f.Size
		data.Size = &n
	}
	if options.AppendLimit {
		n := uint32(MaxMessageBytes)
		data.AppendLimit = &n
	}
	if options.HighestModSeq {
		data.HighestModSeq = uint64(f.HighestModseq)
	}
	return data
}

func (s *session) Status(mailbox string, options *imap.StatusOptions) (*imap.StatusData, error) {
	if options.DeletedStorage {
		return nil, &imap.Error{Type: imap.StatusResponseTypeBad, Text: "DELETED-STORAGE is not supported"}
	}
	f, err := s.findFolder(mailbox, false)
	if err != nil {
		return nil, err
	}
	var deleted *uint32
	if options.NumDeleted {
		n, err := s.countDeleted(f)
		if err != nil {
			return nil, err
		}
		deleted = &n
	}
	return statusData(f, options, deleted), nil
}

func (s *session) countDeleted(f *api.Folder) (uint32, error) {
	if f.Total == 0 || f.UIDNext <= 1 {
		return 0, nil
	}
	ctx, cancel := s.ctx()
	defer cancel()
	n := uint32(0)
	err := s.api.FetchEach(ctx, api.FetchQuery{Folder: api.FolderRef(f.ID), UIDs: "1:" + uitoa(f.UIDNext-1), Limit: 5000}, func(page []api.Message) error {
		for _, m := range page {
			if hasFlag(m.Flags, imap.FlagDeleted) {
				n++
			}
		}
		return nil
	})
	return n, s.imapErr(err, "count deleted")
}

func (s *session) Create(mailbox string, options *imap.CreateOptions) error {
	name := strings.TrimSuffix(mailbox, string(delim))
	if strings.EqualFold(name, "INBOX") {
		return noError(imap.ResponseCodeAlreadyExists, "INBOX already exists")
	}
	ctx, cancel := s.ctx()
	defer cancel()
	_, err := s.api.CreateFolder(ctx, name)
	s.invalidateFolders()
	return s.imapErr(err, "create folder")
}

func (s *session) Delete(mailbox string) error {
	f, err := s.findFolder(mailbox, false)
	if err != nil {
		return err
	}
	if f.Role != "" {
		return noError(imap.ResponseCodeCannot, "Special folders cannot be deleted")
	}
	ctx, cancel := s.ctx()
	defer cancel()
	err = s.api.DeleteFolder(ctx, api.FolderRef(f.ID))
	s.invalidateFolders()
	if api.Code(err) == "conflict" {
		return noError(imap.ResponseCodeHasChildren, "Delete the folders inside this one first")
	}
	return s.imapErr(err, "delete folder")
}

func (s *session) Rename(mailbox, newName string, options *imap.RenameOptions) error {
	f, err := s.findFolder(mailbox, false)
	if err != nil {
		return err
	}
	newName = strings.TrimSuffix(newName, string(delim))
	if strings.EqualFold(newName, "INBOX") {
		return noError(imap.ResponseCodeAlreadyExists, "INBOX already exists")
	}
	ctx, cancel := s.ctx()
	defer cancel()
	defer s.invalidateFolders()
	if f.Role == api.RoleInbox {
		// RFC 3501: renaming INBOX moves its messages to a new folder and
		// leaves INBOX empty.
		dest, err := s.api.CreateFolder(ctx, newName)
		if err != nil {
			return s.imapErr(err, "rename inbox")
		}
		if f.UIDNext > 1 {
			_, err = s.api.Batch(ctx, api.BatchRequest{Action: api.BatchMove, FolderID: f.ID, UIDs: "1:" + uitoa(f.UIDNext-1), ToFolderID: dest.ID})
		}
		return s.imapErr(err, "rename inbox")
	}
	_, err = s.api.RenameFolder(ctx, api.FolderRef(f.ID), newName)
	return s.imapErr(err, "rename folder")
}

func (s *session) Subscribe(mailbox string) error   { return s.setSubscribed(mailbox, true) }
func (s *session) Unsubscribe(mailbox string) error { return s.setSubscribed(mailbox, false) }

func (s *session) setSubscribed(mailbox string, on bool) error {
	f, err := s.findFolder(mailbox, false)
	if err != nil {
		return err
	}
	ctx, cancel := s.ctx()
	defer cancel()
	err = s.api.SetSubscribed(ctx, api.FolderRef(f.ID), on)
	s.invalidateFolders()
	return s.imapErr(err, "subscribe")
}
