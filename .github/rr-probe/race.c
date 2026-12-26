/* A deliberately racy program for the rr probe (#1539): two threads add to one counter without a lock. */
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>

static volatile long counter;
enum { ROUNDS = 20000 };

static void *work(void *arg) {
  (void)arg;
  for (int i = 0; i < ROUNDS; i++) {
    long seen = counter; /* read */
    counter = seen + 1;  /* write: another thread may have written in between */
  }
  return NULL;
}

int main(void) {
  pthread_t a, b;
  pthread_create(&a, NULL, work, NULL);
  pthread_create(&b, NULL, work, NULL);
  pthread_join(a, NULL);
  pthread_join(b, NULL);
  if (counter != 2L * ROUNDS) {
    fprintf(stderr, "LOST UPDATE: counter=%ld expected=%ld\n", counter, 2L * ROUNDS);
    abort();
  }
  return 0;
}
