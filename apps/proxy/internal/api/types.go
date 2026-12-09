package api

// Types of the flaremail HTTP API (/v1) that the proxy uses. They mirror
// packages/api/src/index.ts; fields the proxy does not read are left out.

// Mailbox is the mailbox a login opens.
type Mailbox struct {
	ID          string   `json:"id"`
	DisplayName string   `json:"display_name"`
	Status      string   `json:"status"`
	Addresses   []string `json:"addresses"`
}

// SessionResponse is the answer to POST /v1/sessions.
type SessionResponse struct {
	Token     string  `json:"token"`
	ExpiresAt int64   `json:"expires_at"`
	Mailbox   Mailbox `json:"mailbox"`
	Address   string  `json:"address"`
}

type sessionRequest struct {
	Address  string `json:"address"`
	Password string `json:"password"`
	ClientIP string `json:"client_ip,omitempty"`
	Protocol string `json:"protocol,omitempty"`
}

// Folder roles.
const (
	RoleInbox   = "inbox"
	RoleDrafts  = "drafts"
	RoleSent    = "sent"
	RoleArchive = "archive"
	RoleJunk    = "junk"
	RoleTrash   = "trash"
)

// Folder is a mail folder. Name uses "/" between levels.
type Folder struct {
	ID            int64  `json:"id"`
	Name          string `json:"name"`
	Role          string `json:"role"`
	UIDValidity   uint32 `json:"uid_validity"`
	UIDNext       uint32 `json:"uid_next"`
	Total         uint32 `json:"total"`
	Unseen        uint32 `json:"unseen"`
	Size          int64  `json:"size"`
	HighestModseq int64  `json:"highest_modseq"`
	Subscribed    bool   `json:"subscribed"`
}

// FolderUIDs is what IMAP SELECT needs.
type FolderUIDs struct {
	FolderID       int64   `json:"folder_id"`
	UIDValidity    uint32  `json:"uid_validity"`
	UIDNext        uint32  `json:"uid_next"`
	HighestModseq  int64   `json:"highest_modseq"`
	Total          uint32  `json:"total"`
	Unseen         uint32  `json:"unseen"`
	FirstUnseenUID *uint32 `json:"first_unseen_uid"`
	// Every UID in the folder as a set such as "1:40,42".
	UIDs string `json:"uids"`
	// Removed is set by FolderUIDsRemoved: the UIDs that left the folder
	// after the given modseq, or nil when the Worker's removal records do not
	// reach back that far.
	Removed *string `json:"removed"`
}

type EmailAddress struct {
	Name    string `json:"name"`
	Address string `json:"address"`
}

// EnvelopeAddress is a mailbox, or a named group when Group is set.
type EnvelopeAddress struct {
	Name    string            `json:"name"`
	Address string            `json:"address"`
	Group   []EnvelopeAddress `json:"group,omitempty"`
}

// Envelope holds the decoded fields of IMAP's ENVELOPE.
type Envelope struct {
	Date      string            `json:"date"`
	Subject   string            `json:"subject"`
	From      []EnvelopeAddress `json:"from"`
	Sender    []EnvelopeAddress `json:"sender"`
	ReplyTo   []EnvelopeAddress `json:"reply_to"`
	To        []EnvelopeAddress `json:"to"`
	Cc        []EnvelopeAddress `json:"cc"`
	Bcc       []EnvelopeAddress `json:"bcc"`
	InReplyTo string            `json:"in_reply_to"`
	MessageID string            `json:"message_id"`
}

// Disposition is a parsed Content-Disposition.
type Disposition struct {
	Value  string            `json:"value"`
	Params map[string]string `json:"params"`
}

// MimePart is one node of a message's MIME tree, with byte offsets into the
// raw message.
type MimePart struct {
	// IMAP part number such as "1.2"; empty for a multipart message root.
	Part        string            `json:"part"`
	Type        string            `json:"type"`
	Subtype     string            `json:"subtype"`
	Params      map[string]string `json:"params"`
	ID          string            `json:"id"`
	Description string            `json:"description"`
	Encoding    string            `json:"encoding"`
	Size        int64             `json:"size"`
	Lines       *int64            `json:"lines"`
	MD5         string            `json:"md5"`
	Disposition *Disposition      `json:"disposition"`
	Language    []string          `json:"language"`
	Location    string            `json:"location"`
	HeaderStart int64             `json:"header_start"`
	BodyStart   int64             `json:"body_start"`
	BodyEnd     int64             `json:"body_end"`
	Parts       []*MimePart       `json:"parts,omitempty"`
	Message     *EmbeddedMessage  `json:"message,omitempty"`
}

// EmbeddedMessage describes the message inside a message/rfc822 part.
type EmbeddedMessage struct {
	Envelope  Envelope  `json:"envelope"`
	Structure *MimePart `json:"structure"`
}

// Message is an index entry: a MessageSummary plus, when asked for with
// `fields`, the header, structure and envelope.
type Message struct {
	// ID is a string such as "msg_…". It stays the same across moves.
	ID         string         `json:"id"`
	FolderID   int64          `json:"folder_id"`
	UID        uint32         `json:"uid"`
	Modseq     int64          `json:"modseq"`
	Flags      []string       `json:"flags"`
	ReceivedAt int64          `json:"received_at"`
	Date       *int64         `json:"date"`
	Size       int64          `json:"size"`
	MessageID  string         `json:"message_id"`
	From       *EmailAddress  `json:"from"`
	To         []EmailAddress `json:"to"`
	Cc         []EmailAddress `json:"cc"`
	Subject    string         `json:"subject"`

	Header    *string   `json:"header,omitempty"`
	Structure *MimePart `json:"structure,omitempty"`
	Envelope  *Envelope `json:"envelope,omitempty"`
}

// Page is one page of a list.
type Page[T any] struct {
	Items      []T     `json:"items"`
	NextCursor *string `json:"next_cursor"`
}

// FlagChange changes flags: Set replaces them all.
type FlagChange struct {
	Add    []string  `json:"add,omitempty"`
	Remove []string  `json:"remove,omitempty"`
	Set    *[]string `json:"set,omitempty"`
}

// Batch actions.
const (
	BatchFlags   = "flags"
	BatchMove    = "move"
	BatchCopy    = "copy"
	BatchDelete  = "delete"
	BatchExpunge = "expunge"
)

// BatchRequest selects messages by IDs, or by FolderID plus UIDs.
type BatchRequest struct {
	Action     string      `json:"action"`
	IDs        []string    `json:"ids,omitempty"`
	FolderID   int64       `json:"folder_id,omitempty"`
	UIDs       string      `json:"uids,omitempty"`
	Flags      *FlagChange `json:"flags,omitempty"`
	ToFolderID int64       `json:"to_folder_id,omitempty"`
	// UnchangedSince skips messages changed after it (CONDSTORE); they are
	// listed in BatchResult.Modified. Zero is valid: every message fails.
	UnchangedSince *int64 `json:"unchanged_since,omitempty"`
}

type BatchItem struct {
	ID       string   `json:"id"`
	FolderID int64    `json:"folder_id"`
	UID      uint32   `json:"uid"`
	Modseq   int64    `json:"modseq"`
	Flags    []string `json:"flags"`
	NewID    *string  `json:"new_id"`
	NewUID   *uint32  `json:"new_uid"`
}

type BatchResult struct {
	Items           []BatchItem `json:"items"`
	Modified        []string    `json:"modified"`
	DestUIDValidity *uint32     `json:"dest_uid_validity"`
	Modseq          int64       `json:"modseq"`
}

type AppendResult struct {
	ID          string `json:"id"`
	FolderID    int64  `json:"folder_id"`
	UID         uint32 `json:"uid"`
	UIDValidity uint32 `json:"uid_validity"`
	Modseq      int64  `json:"modseq"`
}

type SendResult struct {
	OutboundID           int64         `json:"outbound_id"`
	CloudflareMessageIDs []string      `json:"cloudflare_message_ids"`
	Dropped              []string      `json:"dropped"`
	SentCopy             *AppendResult `json:"sent_copy"`
}

// LiveEvent is a message on the events WebSocket.
type LiveEvent struct {
	Type           string  `json:"type"`
	Modseq         int64   `json:"modseq"`
	FolderIDs      []int64 `json:"folder_ids"`
	FoldersChanged bool    `json:"folders_changed"`
}

// FetchQuery selects index entries by UID within a folder.
type FetchQuery struct {
	// Folder ID or role.
	Folder string
	// UID set. Long sets are split into several requests.
	UIDs string
	// Any of "header", "structure", "envelope".
	Fields       []string
	ChangedSince int64
	Limit        int
}
