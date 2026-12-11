//go:build windows

package main

import "testing"

func TestProfileConstants(t *testing.T) {
	if profileCN != "workbuddy-cn" {
		t.Fatalf("profileCN = %q", profileCN)
	}
	if profileAI != "workbuddy-ai" {
		t.Fatalf("profileAI = %q", profileAI)
	}
	if profileCodeCN != "codebuddy-cn" {
		t.Fatalf("profileCodeCN = %q", profileCodeCN)
	}
	if profileCodeIntl != "codebuddy-intl" {
		t.Fatalf("profileCodeIntl = %q", profileCodeIntl)
	}
}
