//go:build linux

package main

import "syscall"

func allowAttach() {
	// PR_SET_PTRACER, PR_SET_PTRACER_ANY. Only for this disposable fixture.
	_, _, errno := syscall.RawSyscall(syscall.SYS_PRCTL, 0x59616d61, ^uintptr(0), 0)
	if errno != 0 {
		panic(errno)
	}
}
