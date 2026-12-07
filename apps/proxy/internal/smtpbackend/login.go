package smtpbackend

import (
	"github.com/emersion/go-sasl"
)

// loginServer implements the obsolete but common LOGIN SASL mechanism
// (draft-murchison-sasl-login): the server asks for the username, then the
// password.
type loginServer struct {
	authenticate func(username, password string) error
	step         int
	username     string
}

func newLoginServer(authenticate func(username, password string) error) sasl.Server {
	return &loginServer{authenticate: authenticate}
}

func (s *loginServer) Next(response []byte) (challenge []byte, done bool, err error) {
	switch s.step {
	case 0:
		s.step = 1
		if response != nil {
			// The username came as an initial response (AUTH LOGIN <user>).
			s.username = string(response)
			s.step = 2
			return []byte("Password:"), false, nil
		}
		return []byte("Username:"), false, nil
	case 1:
		s.username = string(response)
		s.step = 2
		return []byte("Password:"), false, nil
	case 2:
		s.step = 3
		return nil, true, s.authenticate(s.username, string(response))
	}
	return nil, true, sasl.ErrUnexpectedClientResponse
}
