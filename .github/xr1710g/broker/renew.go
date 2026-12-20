// SPDX-License-Identifier: Apache-2.0
package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"time"

	"golang.org/x/crypto/acme"
)

func account(path string) (*ecdsa.PrivateKey, error) {
	raw, e := os.ReadFile(path)
	if errors.Is(e, os.ErrNotExist) {
		k, e := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if e != nil {
			return nil, e
		}
		der, e := x509.MarshalECPrivateKey(k)
		if e != nil {
			return nil, e
		}
		raw = pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: der})
		f, e := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if e != nil {
			return nil, e
		}
		_, e = f.Write(raw)
		err := f.Close()
		if e != nil {
			return nil, e
		}
		if err != nil {
			return nil, err
		}
		return k, nil
	}
	if e != nil {
		return nil, e
	}
	block, _ := pem.Decode(raw)
	if block == nil {
		return nil, errors.New("invalid ACME account file")
	}
	return x509.ParseECPrivateKey(block.Bytes)
}

func (b *broker) issue(test bool) error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	url, path := acme.LetsEncryptURL, dir+"account.pem"
	if test {
		url = "https://acme-staging-v02.api.letsencrypt.org/directory"
		path = "/tmp/acmebroker-staging.pem"
	}
	k, e := account(path)
	if e != nil {
		return e
	}
	ca := &acme.Client{Key: k, DirectoryURL: url}
	if _, e = ca.Register(ctx, &acme.Account{}, acme.AcceptTOS); e != nil && !errors.Is(e, acme.ErrAccountAlreadyExists) {
		return fmt.Errorf("account: %w", e)
	}
	name := b.cfg.Router
	order, e := ca.AuthorizeOrder(ctx, acme.DomainIDs(name))
	if e != nil {
		return e
	}
	for _, u := range order.AuthzURLs {
		a, e := ca.GetAuthorization(ctx, u)
		if e != nil {
			return e
		}
		if a.Status == acme.StatusValid {
			continue
		}
		var ch *acme.Challenge
		for _, c := range a.Challenges {
			if c.Type == "dns-01" {
				ch = c
				break
			}
		}
		if ch == nil {
			return errors.New("no dns-01 challenge")
		}
		txt, e := ca.DNS01ChallengeRecord(ch.Token)
		if e != nil {
			return e
		}
		if e = b.update(ctx, name, txt, false); e != nil {
			return e
		}
		defer func() {
			clean, stop := context.WithTimeout(context.Background(), 45*time.Second)
			defer stop()
			if b.update(clean, name, txt, true) != nil {
				if !test {
					b.event("TXT cleanup pending")
				} else {
					fmt.Println("TXT cleanup pending")
				}
			}
		}()
		time.Sleep(25 * time.Second)
		if _, e = ca.Accept(ctx, ch); e != nil {
			return e
		}
		if _, e = ca.WaitAuthorization(ctx, u); e != nil {
			return e
		}
	}
	if _, e = ca.WaitOrder(ctx, order.URI); e != nil {
		return e
	}
	// Reuse the existing router key so deployment only replaces one file.
	pair, e := tls.LoadX509KeyPair(cert, key)
	if e != nil {
		return e
	}
	signer := pair.PrivateKey
	if test {
		signer, e = ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if e != nil {
			return e
		}
	}
	csr, e := x509.CreateCertificateRequest(rand.Reader, &x509.CertificateRequest{DNSNames: []string{name}}, signer)
	if e != nil {
		return e
	}
	chain, _, e := ca.CreateOrderCert(ctx, order.FinalizeURL, csr, true)
	if e != nil {
		return e
	}
	if len(chain) < 2 {
		return errors.New("incomplete chain")
	}
	leaf, e := x509.ParseCertificate(chain[0])
	if e != nil || leaf.VerifyHostname(name) != nil || len(leaf.DNSNames) != 1 || leaf.DNSNames[0] != name {
		return errors.New("unexpected hostname")
	}
	if test {
		return nil
	}
	roots := x509.NewCertPool()
	var bundle []byte
	for i, der := range chain {
		bundle = append(bundle, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})...)
		if i > 0 {
			caCert, e := x509.ParseCertificate(der)
			if e != nil {
				return e
			}
			roots.AddCert(caCert)
		}
	}
	if _, e = leaf.Verify(x509.VerifyOptions{DNSName: name, Intermediates: roots}); e != nil {
		return e
	}
	old, e := current()
	if e != nil || !leaf.NotAfter.After(old.NotAfter) {
		return errors.New("certificate does not extend validity")
	}
	if e = os.WriteFile(cert+".new", bundle, 0600); e != nil {
		return e
	}
	if _, e = tls.LoadX509KeyPair(cert+".new", key); e != nil {
		return e
	}
	if e = os.Link(cert, cert+".prev"); e != nil {
		return e
	}
	if e = os.Rename(cert+".new", cert); e != nil {
		os.Remove(cert + ".prev")
		return e
	}
	if exec.Command("/etc/init.d/uhttpd", "restart").Run() != nil || !b.checkTLS(leaf) {
		if e = os.Rename(cert+".prev", cert); e != nil {
			return e
		}
		exec.Command("/etc/init.d/uhttpd", "restart").Run()
		return errors.New("HTTPS verification failed; rolled back")
	}
	os.Remove(cert + ".prev")
	b.mu.Lock()
	b.status.Expires = leaf.NotAfter.Unix()
	b.mu.Unlock()
	return nil
}
func (b *broker) checkTLS(leaf *x509.Certificate) bool {
	for i := 0; i < 6; i++ {
		time.Sleep(time.Second)
		conn, e := tls.DialWithDialer(&net.Dialer{Timeout: 3 * time.Second}, "tcp", b.cfg.Listen+":443", &tls.Config{ServerName: b.cfg.Router})
		if e == nil {
			ok := conn.ConnectionState().PeerCertificates[0].Equal(leaf)
			conn.Close()
			return ok
		}
	}
	return false
}
func (b *broker) renew() {
	time.Sleep(45 * time.Second)
	for {
		leaf, e := current()
		if e == nil && time.Until(leaf.NotAfter) < 30*24*time.Hour && backend(b.cfg.Router) != "waiting" {
			if e = b.issue(false); e != nil {
				b.event("renewal failed; retry in 12h")
			} else {
				b.event("renewed")
			}
		}
		time.Sleep(12 * time.Hour)
	}
}
