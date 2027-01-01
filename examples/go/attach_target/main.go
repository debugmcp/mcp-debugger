package main

import (
	"fmt"
	"time"
)

func tick(n int) {
	value := n * 2 // breakpoint
	fmt.Println("tick", n, value)
}

func worker() {
	for {
		time.Sleep(100 * time.Millisecond)
	}
}

func main() {
	allowAttach()
	go worker()
	for n := 1; ; n++ {
		tick(n)
		time.Sleep(time.Second)
	}
}
